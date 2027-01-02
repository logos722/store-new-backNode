const {randomUUID} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const Group = require('../models/variant-group.model');
const {ProductCard, CatalogState} = require('../models/catalog-storage.model');
const {withReferenceWrite, loadReferences, createReferenceContext} = require('./catalog-references');
const {publicationVersion, catalogVersion} = require('./catalog-publication');
const {variantsVersion, variantsEnabled} = require('./catalog-variants');
const {fields, revision: validRevision, id: validId} = require('./catalog-content');

function fail(code, status, path) {
  throw Object.assign(new Error(code), {code, status,
    ...(path ? {fields: [{path, code}]} : {})});
}

function text(value, max, path, required = false) {
  if (typeof value !== 'string') fail('INVALID_BODY', 400, path);
  const trimmed = value.trim();
  if (trimmed.length > max || (required && !trimmed)) fail('VALIDATION_FAILED', 422, path);
  return trimmed;
}

// Full snapshots and exact JSON types, before IO or Mongoose casting.
function draftInput(draft) {
  if (!fields(draft, ['name', 'option', 'members'])
    || !fields(draft.option, ['name', 'unit']) || !Array.isArray(draft.members)) {
    fail('INVALID_BODY', 400);
  }
  const name = text(draft.name, 300, 'draft.name');
  const option = {name: text(draft.option.name, 100, 'draft.option.name'), unit: null};
  if (draft.option.unit !== undefined && draft.option.unit !== null) {
    option.unit = text(draft.option.unit, 30, 'draft.option.unit') || null;
  }
  if (draft.members.length > 32) fail('VALIDATION_FAILED', 422, 'draft.members');
  const ids = new Set();
  const labels = new Set();
  const members = draft.members.map((member, index) => {
    const path = `draft.members.${index}`;
    if (!fields(member, ['id', 'label'])) fail('INVALID_BODY', 400, path);
    const id = text(member.id, 200, `${path}.id`, true);
    // Product externalId is exact; trimming must not silently select another SKU.
    if (id !== member.id || ids.has(id)) fail('VALIDATION_FAILED', 422, `${path}.id`);
    const label = text(member.label, 80, `${path}.label`, true);
    const normalized = label.toLowerCase().replace(/\s+/gu, ' ');
    if (labels.has(normalized)) fail('VALIDATION_FAILED', 422, `${path}.label`);
    ids.add(id);
    labels.add(normalized);
    return {id, label};
  });
  return {name, option, members};
}

function mutationInput(body, operation) {
  const keys = operation === 'create' ? ['draft'] : operation === 'save' ? ['revision', 'draft'] : ['revision'];
  if (!fields(body, keys) || (operation !== 'create' && !validRevision(body.revision))) {
    fail('INVALID_BODY', 400);
  }
  return operation === 'create' || operation === 'save' ? draftInput(body.draft) : null;
}

function contentDto(content) {
  return {name: content.name, option: {name: content.option.name, unit: content.option.unit},
    members: content.members.map(({id, label}) => ({id, label}))};
}

function detailDto(group) {
  return {contractVersion: 1, id: group._id, revision: group.revision, draft: contentDto(group.draft),
    published: group.published ? {revision: group.published.revision,
      content: contentDto(group.published.content), publishedAt: group.published.publishedAt,
      publishedBy: group.published.publishedBy} : null};
}

async function findGroup(id) {
  if (!validId(id)) fail('INVALID_QUERY', 400);
  const group = await Group.findById(id).lean();
  if (!group) fail('VARIANT_GROUP_NOT_FOUND', 404);
  return group;
}

async function detail(id) {
  return detailDto(await findGroup(id));
}

function listPipeline(options) {
  const match = options.q ? {'draft.name': {$regex: options.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i'}} : {};
  return [
    {$match: match},
    {$sort: {updatedAt: -1, _id: 1}},
    {$project: {_id: 0, id: '$_id', name: '$draft.name', revision: 1,
      publication: {$cond: [{$eq: ['$published', null]}, 'draft', 'published']},
      hasUnpublishedChanges: {$or: [{$eq: ['$published', null]}, {$ne: ['$draft', '$published.content']}]}}},
    {$facet: {metadata: [{$count: 'total'}], items: [{$skip: options.skip}, {$limit: options.limit}]}},
  ];
}

async function list(options) {
  const [result] = await Group.aggregate(listPipeline(options)).collation({locale: 'simple'});
  const total = result.metadata[0]?.total || 0;
  return {contractVersion: 1, items: result.items, page: options.page, limit: options.limit,
    total, totalPages: Math.ceil(total / options.limit)};
}

async function requireClaimIndex() {
  let indexes;
  try { indexes = await Group.collection.listIndexes().toArray(); }
  catch (error) {if (error.code !== 26) throw error;}
  const index = indexes?.find(value => value.name === 'variant_member_unique');
  if (!index?.unique || index.hidden || !isDeepStrictEqual(index.key, {claims: 1})
    || !isDeepStrictEqual(index.partialFilterExpression, {claims: {$type: 'string'}})
    || (index.collation && index.collation.locale !== 'simple')) fail('STORAGE_UNAVAILABLE', 503);
}

async function validateMembers(draft) {
  if (!draft.name || !draft.option.name || draft.members.length < 2) fail('PUBLISH_INVALID', 422, 'draft');
  const ids = draft.members.map(member => member.id);
  const cards = await ProductCard.find({schemaVersion: 2, externalId: {$in: ids}})
    .select('externalId published.content.categoryId').lean();
  const byId = new Map(cards.map(card => [card.externalId, card]));
  const context = createReferenceContext(await loadReferences());
  let categoryId;
  for (const [index, id] of ids.entries()) {
    const card = byId.get(id);
    const category = card?.published?.content.categoryId;
    if (!category || !context.activeIds.has(category) || context.parentIds.has(category)
      || (categoryId !== undefined && categoryId !== category)) {
      fail('PUBLISH_INVALID', 422, `draft.members.${index}.id`);
    }
    categoryId = category;
  }
}

// Caller holds withReferenceWrite, shared with group publish and references.
async function assertMemberCategory(externalId, categoryId) {
  // Repeat the partial-index predicate so Mongo can prove index eligibility.
  const group = await Group.findOne({claims: {$eq: externalId, $type: 'string'}}).select('published').lean();
  if (!group?.published) return;
  const member = await ProductCard.findOne({externalId, schemaVersion: 2}).select('published.content.categoryId').lean();
  if (member?.published?.content.categoryId !== categoryId) fail('VARIANT_MEMBER_CONFLICT', 409, 'draft.categoryId');
}

async function mutate(operation, id, body, actor) {
  const draft = mutationInput(body, operation);
  if (operation !== 'create' && !validId(id)) fail('INVALID_QUERY', 400);
  return withReferenceWrite(async () => {
    const state = await CatalogState.findOne({_id: 'catalog', schemaVersion: 2}).lean();
    if (!state) fail('STORAGE_UNAVAILABLE', 503);
    const now = new Date();
    if (operation === 'create') {
      return detailDto((await Group.create({_id: randomUUID(), draft, revision: 1,
        createdAt: now, updatedAt: now, createdBy: actor, updatedBy: actor})).toObject());
    }
    const previous = await findGroup(id);
    if (previous.revision !== body.revision) fail('REVISION_CONFLICT', 409);
    const changes = {updatedAt: now, updatedBy: actor};
    if (operation === 'save') changes.draft = draft;
    else {
      await requireClaimIndex();
      let content = null;
      if (operation === 'publish') {
        try {content = draftInput(previous.draft);}
        catch (error) {
          if (!['INVALID_BODY', 'VALIDATION_FAILED'].includes(error.code)) throw error;
          fail('PUBLISH_INVALID', 422, error.fields?.[0]?.path || 'draft');
        }
      }
      if (content) await validateMembers(content);
      Object.assign(changes, {published: content ? {revision: body.revision + 1, content,
        publishedAt: now, publishedBy: actor} : null,
      claims: content ? content.members.map(member => member.id) : [],
      publicationRevision: body.revision + 1, invalidation: 'pending'});
    }
    let updated;
    try {
      updated = await Group.findOneAndUpdate({_id: id, revision: body.revision},
        {$set: changes, $inc: {revision: 1}}, {returnDocument: 'after', runValidators: true}).lean();
    } catch (error) {
      if (error.code !== 11000) throw error;
      const conflict = await Group.findOne({_id: {$ne: id}, claims: {$in: changes.claims, $type: 'string'}})
        .select('claims').lean();
      const index = previous.draft.members.findIndex(member => conflict?.claims.includes(member.id));
      fail('VARIANT_MEMBER_CONFLICT', 409, index >= 0 ? `draft.members.${index}.id` : 'draft.members');
    }
    if (!updated) fail('REVISION_CONFLICT', 409);
    if (operation === 'save') return detailDto(updated);
    const registry = await loadReferences();
    const baseVersion = catalogVersion(state, registry, await publicationVersion(ProductCard));
    return {contractVersion: 1, group: detailDto(updated),
      catalogVersion: variantsVersion(baseVersion, await groupPublicationVersion(), variantsEnabled()), invalidation: 'pending'};
  });
}

async function groupPublicationVersion() {
  const [result] = await Group.aggregate([
    {$match: {publicationRevision: {$gt: 0}}},
    {$group: {_id: null, revision: {$sum: {$toDecimal: '$publicationRevision'}}}},
  ]);
  return result ? String(result.revision) : '0';
}

module.exports = {detail, list, listPipeline, mutate, draftInput, mutationInput, assertMemberCategory,
  requireClaimIndex, groupPublicationVersion};
