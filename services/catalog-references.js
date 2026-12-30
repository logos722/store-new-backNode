const {randomUUID} = require('node:crypto');
const {calculateObjectSize} = require('mongoose').mongo.BSON;
const References = require('../models/catalog-references.model');
const {ProductCard} = require('../models/catalog-storage.model');

const fail = (code, status = 422) => { throw Object.assign(new Error(code), {code, status}); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const identifier = value => text(value, 200) && /^[A-Za-z0-9-]+$/.test(value);
const unique = values => new Set(values).size === values.length;
const fields = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));

function categoryInput(body, patch = false) {
  const keys = ['name', 'slug', 'parentId', 'sortOrder', 'active', 'legacyGroupIds'];
  if (!fields(body, patch ? [...keys, 'revision'] : keys) || !Object.keys(body).length)
    fail('INVALID_BODY', 400);
  if (patch && (!Number.isSafeInteger(body.revision) || body.revision < 1
    || body.revision >= Number.MAX_SAFE_INTEGER)) fail('INVALID_BODY', 400);
  for (const key of keys) {
    if (patch && !Object.hasOwn(body, key)) continue;
    const value = body[key];
    if (key === 'name' && !text(value, 200)) fail('INVALID_BODY', 400);
    if (key === 'slug' && !(text(value, 100) && /^[A-Za-z0-9-]+$/.test(value))) fail('INVALID_BODY', 400);
    if (key === 'parentId' && value !== null && !identifier(value)) fail('INVALID_BODY', 400);
    if (key === 'sortOrder' && (!Number.isSafeInteger(value) || value < 0 || value > 1e6)) fail('INVALID_BODY', 400);
    if (key === 'active' && typeof value !== 'boolean') fail('INVALID_BODY', 400);
    if (key === 'legacyGroupIds' && value !== undefined && (!Array.isArray(value) || value.length > 100
      || !value.every(identifier) || !unique(value))) fail('INVALID_BODY', 400);
  }
  return body;
}

function definitionInput(body, patch = false) {
  const keys = ['name', 'type', 'unit', 'options', 'categoryIds', 'filterable'];
  if (!fields(body, patch ? [...keys, 'revision'] : keys) || !Object.keys(body).length)
    fail('INVALID_BODY', 400);
  if (patch && (!Number.isSafeInteger(body.revision) || body.revision < 1
    || body.revision >= Number.MAX_SAFE_INTEGER)) fail('INVALID_BODY', 400);
  for (const key of keys) {
    if (patch && !Object.hasOwn(body, key)) continue;
    const value = body[key];
    if (key === 'name' && !text(value, 200)) fail('INVALID_BODY', 400);
    if (key === 'type' && !['text', 'number', 'enum', 'bool'].includes(value)) fail('INVALID_BODY', 400);
    if (key === 'unit' && value !== null && !text(value, 30)) fail('INVALID_BODY', 400);
    if (key === 'filterable' && typeof value !== 'boolean') fail('INVALID_BODY', 400);
    if (key === 'categoryIds' && (!Array.isArray(value) || value.length > 100
      || !value.every(identifier) || !unique(value))) fail('INVALID_BODY', 400);
    if (key === 'options' && (!Array.isArray(value) || value.length > 100 || !value.every(option =>
      fields(option, ['id', 'label']) && identifier(option.id) && text(option.label, 200))
      || !unique(value.map(option => option.id)))) fail('INVALID_BODY', 400);
  }
  return body;
}

function categoryPaths(categories) {
  const byId = new Map(categories.map(category => [category.id, category]));
  const paths = new Map();
  for (const category of categories) {
    if (paths.has(category.id)) continue;
    const pending = [];
    const visited = new Set();
    let node = category;
    while (node && !paths.has(node.id)) {
      if (visited.has(node.id)) fail('CATEGORY_CYCLE', 409);
      visited.add(node.id);
      pending.push(node);
      if (node.parentId !== null && !byId.has(node.parentId)) fail('CATEGORY_NOT_FOUND', 422);
      node = byId.get(node.parentId);
    }
    let path = node ? paths.get(node.id) : [];
    for (const ancestor of pending.reverse()) {
      path = [...path, ancestor.id];
      paths.set(ancestor.id, path);
    }
  }
  return paths;
}

function createReferenceContext(registry, paths = categoryPaths(registry.categories)) {
  const categoriesById = new Map(registry.categories.map(category => [category.id, category]));
  const parentIds = new Set(registry.categories.map(category => category.parentId));
  const ancestorsById = new Map([...paths].map(([id, path]) => [id, new Set(path)]));
  const activeIds = new Set(registry.categories.filter(category => paths.get(category.id)
    .every(id => categoriesById.get(id).active)).map(category => category.id));
  const definitionsById = new Map(registry.definitions.map(definition => [definition.id, definition]));
  const optionIdsByDefinition = new Map(registry.definitions.map(definition => [
    definition.id, new Set(definition.options.map(option => option.id)),
  ]));
  return {paths, categoriesById, parentIds, ancestorsById, activeIds, definitionsById, optionIdsByDefinition};
}

function validateRegistry(registry) {
  if (registry.categories.length > 1000 || registry.definitions.length > 1000
    || calculateObjectSize(registry) > 4 * 1024 * 1024) fail('REFERENCE_LIMIT', 409);
  const paths = categoryPaths(registry.categories);
  // IDs, canonical slugs, retained aliases and explicit ERP mappings share a namespace.
  const names = new Map();
  for (const category of registry.categories) {
    for (const name of [category.id, category.slug, ...category.aliases, ...category.legacyGroupIds]) {
      const owner = names.get(name);
      if (owner && owner !== category.id) fail('CATEGORY_IDENTIFIER_CONFLICT', 409);
      names.set(name, category.id);
    }
  }
  for (const definition of registry.definitions) {
    if (definition.type !== 'number' && definition.unit !== null) fail('INVALID_DEFINITION');
    if (definition.type !== 'enum' && definition.options.length) fail('INVALID_DEFINITION');
    if (definition.type === 'enum' && !definition.options.length) fail('INVALID_DEFINITION');
    if (definition.categoryIds.some(id => !paths.has(id))) fail('CATEGORY_NOT_FOUND');
  }
  return paths;
}

function validateContent(content, registry, {published = false, context = createReferenceContext(registry)} = {}) {
  const category = context.categoriesById.get(content.categoryId);
  if (content.categoryId !== null && !category) fail('CATEGORY_NOT_FOUND');
  if (category && context.parentIds.has(category.id)) fail('CATEGORY_IN_USE', 409);
  const ancestors = context.ancestorsById.get(category?.id);
  if (published && (!category || !text(content.name, 300)
    || !context.activeIds.has(category.id))) fail('PUBLISH_INVALID');
  const values = content.attributes || [];
  if (!Array.isArray(values) || values.length > 100 || !unique(values.map(value => value?.definitionId)))
    fail('INVALID_ATTRIBUTE');
  for (const attribute of values) {
    if (!fields(attribute, ['definitionId', 'type', 'value'])) fail('INVALID_ATTRIBUTE');
    const definition = context.definitionsById.get(attribute.definitionId);
    if (!definition || definition.type !== attribute.type
      || (definition.categoryIds.length && !definition.categoryIds.some(id => ancestors?.has(id))))
      fail('INVALID_ATTRIBUTE');
    const value = attribute.value;
    if (definition.type === 'text' && (typeof value !== 'string' || value.length > 1000)) fail('INVALID_ATTRIBUTE');
    if (definition.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) fail('INVALID_ATTRIBUTE');
    if (definition.type === 'bool' && typeof value !== 'boolean') fail('INVALID_ATTRIBUTE');
    if (definition.type === 'enum' && !context.optionIdsByDefinition.get(definition.id).has(value)) fail('INVALID_ATTRIBUTE');
  }
}

async function loadReferences() {
  return await References.findById('catalog').lean() || {
    _id: 'catalog', revision: 0, version: 'empty', categories: [], definitions: [], invalidation: 'complete',
  };
}

// Shared by all content/reference writers, including the future AC-12 publish.
// No expiry: a paused writer must never resume after another writer stole its lock.
// Crash recovery is an explicit offline operation with every catalog writer stopped.
async function withReferenceWrite(operation) {
  const owner = randomUUID();
  for (let attempt = 0; ; attempt++) {
    try { await References.WriteLock.create({_id: 'catalog', owner, createdAt: new Date()}); break; }
    catch (error) {
      if (error.code !== 11000) throw error;
      if (attempt >= 100) fail('REFERENCE_BUSY', 409);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  try { return await operation(); }
  finally { await References.WriteLock.deleteOne({_id: 'catalog', owner}); }
}

async function validateExistingContent(previous, next, context) {
  const used = new Set();
  for await (const card of ProductCard.find({schemaVersion: 2}).select('draft published').lean().cursor()) {
    for (const [content, published] of [[card.draft, false], [card.published?.content, true]]) {
      if (!content) continue;
      try { validateContent(content, next, {published, context}); }
      catch { fail('REFERENCE_IN_USE', 409); }
      for (const attribute of content.attributes || []) used.add(attribute.definitionId);
    }
  }
  for (const definition of previous.definitions) {
    const updated = context.definitionsById.get(definition.id);
    if (used.has(definition.id) && (!updated || updated.type !== definition.type || updated.unit !== definition.unit))
      fail('DEFINITION_IN_USE', 409);
  }
}

async function mutateReferences(kind, operation, id, body, actor) {
  // Input validation is deliberately before the first reference/product IO.
  if (id !== undefined && !identifier(id)) fail('INVALID_BODY', 400);
  if (operation === 'delete') {
    if (!fields(body, ['revision']) || !Number.isSafeInteger(body.revision) || body.revision < 1)
      fail('INVALID_BODY', 400);
  } else (kind === 'categories' ? categoryInput : definitionInput)(body, operation === 'patch');
  return withReferenceWrite(() => commitReferences(kind, operation, id, body, actor));
}

async function commitReferences(kind, operation, id, body, actor) {
  const previous = await loadReferences();
  if (previous.revision >= Number.MAX_SAFE_INTEGER) fail('REFERENCE_LIMIT', 409);
  const next = structuredClone(previous);
  const items = next[kind];
  let item = items.find(value => value.id === id);
  if (operation !== 'create') {
    if (!item) fail(kind === 'categories' ? 'CATEGORY_NOT_FOUND' : 'DEFINITION_NOT_FOUND', 404);
    if (item.revision !== body.revision) fail('REVISION_CONFLICT', 409);
  }
  if (operation === 'delete') {
    if (kind === 'categories' && (item.aliases.length || item.legacyGroupIds.length
      || next.categories.some(node => node.parentId === id)
      || next.definitions.some(definition => definition.categoryIds.includes(id)))) fail('CATEGORY_IN_USE', 409);
    items.splice(items.indexOf(item), 1);
  } else {
    const {revision: _revision, ...changes} = body;
    if (operation === 'create') {
      item = {id: randomUUID(), ...(kind === 'categories' ? {aliases: [], legacyGroupIds: []} : {}), revision: 0};
      items.push(item);
    }
    if (kind === 'categories' && item.slug && changes.slug && item.slug !== changes.slug) {
      item.aliases = [...new Set([...item.aliases, item.slug])].filter(alias => alias !== changes.slug);
    }
    // ERP mappings are append-only, like aliases, so old URLs cannot be reassigned.
    if (kind === 'categories' && changes.legacyGroupIds) {
      changes.legacyGroupIds = [...new Set([...item.legacyGroupIds, ...changes.legacyGroupIds])];
      if (changes.legacyGroupIds.length > 100) fail('REFERENCE_LIMIT', 409);
    }
    Object.assign(item, changes, {revision: item.revision + 1, updatedAt: new Date().toISOString(), updatedBy: actor});
  }
  next.revision++;
  next.version = randomUUID();
  next.invalidation = 'pending'; // Durable intent in the same authoritative write (AC-20 consumes it).
  const paths = validateRegistry(next);
  await validateExistingContent(previous, next, createReferenceContext(next, paths));
  let result;
  try {
    result = await References.findOneAndUpdate({_id: 'catalog', revision: previous.revision}, {$set: next},
      {upsert: previous.revision === 0, returnDocument: 'after', runValidators: true}).lean();
  } catch (error) {
    if (error.code === 11000) fail('REVISION_CONFLICT', 409);
    throw error;
  }
  if (!result) fail('REVISION_CONFLICT', 409);
  return {item, catalogVersion: result.version, invalidation: result.invalidation};
}

module.exports = {loadReferences, mutateReferences, validateContent, validateRegistry, categoryPaths,
  categoryInput, definitionInput, withReferenceWrite, createReferenceContext};
