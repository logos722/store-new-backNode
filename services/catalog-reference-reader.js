const {loadReferences, createReferenceContext, validateRegistry} = require('./catalog-references');

const literal = value => ({$literal: value});

function definitionForAttribute(definitions) {
  return {$arrayElemAt: [{$filter: {
    input: literal(definitions),
    as: 'definition',
    cond: {$eq: ['$$definition.id', '$$attribute.definitionId']},
  }}, 0]};
}

function attributeStages(definitions) {
  const enumLabel = {$let: {
    vars: {option: {$arrayElemAt: [{$filter: {
      input: '$$definition.options',
      as: 'option',
      cond: {$eq: ['$$option.id', '$$attribute.value']},
    }}, 0]}},
    in: '$$option.label',
  }};
  const numberLabel = {$concat: [
    {$toString: '$$attribute.value'},
    {$cond: [{$ne: ['$$definition.unit', null]}, {$concat: [' ', '$$definition.unit']}, '']},
  ]};
  const displayedValue = {$switch: {
    branches: [
      {case: {$eq: ['$$attribute.type', 'enum']}, then: enumLabel},
      {case: {$eq: ['$$attribute.type', 'bool']}, then: {$cond: ['$$attribute.value', 'Да', 'Нет']}},
      {case: {$eq: ['$$attribute.type', 'number']}, then: numberLabel},
    ],
    default: '$$attribute.value',
  }};
  const attributes = {$map: {
    input: '$published.content.attributes',
    as: 'attribute',
    in: {$let: {
      vars: {definition: definitionForAttribute(definitions)},
      in: {
        definitionId: '$$attribute.definitionId',
        type: '$$attribute.type',
        value: '$$attribute.value',
        unit: {$cond: [{$eq: ['$$attribute.type', 'number']}, '$$definition.unit', '$$REMOVE']},
      },
    }},
  }};
  const characteristics = {$arrayToObject: {$map: {
    input: '$attributes',
    as: 'attribute',
    in: {$let: {
      vars: {definition: definitionForAttribute(definitions)},
      in: {k: '$$definition.name', v: displayedValue},
    }},
  }}};
  return [{$set: {attributes}}, {$set: {characteristics}}];
}

function createReferenceReader({load = loadReferences, media} = {}) {
  return {async pin() {
    const registry = await load();
    if (!registry.revision) throw Object.assign(new Error('Catalog references unavailable'), {code: 'CATALOG_UNAVAILABLE'});
    const paths = validateRegistry(registry);
    const context = createReferenceContext(registry, paths);
    const active = registry.categories.filter(category => context.activeIds.has(category.id));
    const categoryIds = active.map(category => category.id);
    const categoryIndexes = new Map(categoryIds.map((id, index) => [id, index]));
    const resolveCategory = identifier => active.find(node =>
      [node.id, node.slug, ...node.aliases, ...node.legacyGroupIds].includes(identifier));
    const categoryMatch = identifier => {
      const selected = resolveCategory(identifier);
      if (!selected) return null;
      return {'published.content.categoryId': {$in: active.filter(node => paths.get(node.id).includes(selected.id)).map(node => node.id)}};
    };
    const definitions = registry.definitions;
    const categoryExpression = {$switch: {
      branches: active.map(category => ({
        case: {$eq: ['$published.content.categoryId', literal(category.id)]},
        // Compact integer paths keep the aggregation command below Mongo's BSON
        // limit even for a deep 1000-node tree; expand IDs once after selection.
        then: literal({name: category.name, path: paths.get(category.id).map(id => categoryIndexes.get(id))}),
      })), default: null,
    }};
    // Empty registries need a valid expression too ($switch requires a branch).
    const categoryStage = active.length ? categoryExpression : literal(null);
    // AC-11 owns asset schemas/URLs. Until it supplies read-only stages, fail closed
    // for a nonempty gallery instead of manufacturing public URLs for draft uploads.
    const mediaStages = media ? (await media.pin()).stages : [{$set: {
      gallery: {$cond: [{$eq: [{$size: '$published.content.gallery'}, 0]}, [], null]},
    }}];
    if (!Array.isArray(mediaStages)) throw new Error('Invalid media reference reader');
    return {
      version: registry.version,
      categories: active.map(({id, name, slug, aliases, parentId, sortOrder}) => ({id, name, slug, aliases, parentId, sortOrder})),
      definitions: definitions.filter(definition => definition.filterable),
      categoryMatch,
      resolveCategory: identifier => resolveCategory(identifier)?.id,
      stages: [
        {$set: {resolvedCategory: categoryStage}},
        {$set: {
          category: '$resolvedCategory.name',
          categoryPath: {$map: {
            input: '$resolvedCategory.path',
            as: 'index',
            in: {$arrayElemAt: [literal(categoryIds), '$$index']},
          }},
        }},
        {$unset: 'resolvedCategory'},
        ...attributeStages(definitions),
        ...mediaStages,
      ],
    };
  }};
}

module.exports = {createReferenceReader};
