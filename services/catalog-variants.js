const Group = require('../models/variant-group.model');

function variantsEnabled(env = process.env) {
  const value = env.CATALOG_VARIANTS_ENABLED ?? 'false';
  if (!['true', 'false'].includes(value)) {
    throw Object.assign(new Error('CATALOG_READER_CONFIGURATION'), {code: 'CATALOG_READER_CONFIGURATION'});
  }
  return value === 'true';
}

function variantsVersion(version, revision, enabled) {
  if (!enabled && revision === '0') return version;
  return JSON.stringify([version, `variants:${revision}`, `variantsEnabled:${enabled}`]);
}

// Capture content and its version in the same read. Later queries never join the
// mutable group collection, even if a publisher removes or moves a member.
async function pinVariants({enabled = false, model = Group} = {}) {
  const documents = await model.find({publicationRevision: {$gt: 0}})
    .select('published publicationRevision').lean();
  const revision = documents.reduce((sum, group) => sum + BigInt(group.publicationRevision), 0n).toString();
  const groups = enabled ? documents.filter(group => group.published).map(group => ({
    id: group._id, ...group.published.content,
  })) : [];
  const byMember = new Map(groups.flatMap(group => group.members.map(member => [member.id, group])));
  const stages = groups.length ? [{$set: {variant: {$switch: {
    branches: groups.map(group => ({
      case: {$in: ['$externalId', {$literal: group.members.map(member => member.id)}]},
      then: {$literal: {id: group.id, name: group.name, option: group.option,
        memberIds: group.members.map(member => member.id)}},
    })), default: null,
  }}}}] : [];
  return {revision, enabled, byMember, stages};
}

const identity = {$cond: [{$ifNull: ['$variant.id', false]}, {group: '$variant.id'}, {sku: '$externalId'}]};
const groupDto = group => ({id: group.id, name: group.name,
  option: {name: group.option.name, unit: group.option.unit ?? null}});

// Filters run before these stages. Only matching SKU participate in selection.
const collapseVariants = [
  {$set: {
    variantRank: {$cond: ['$canPurchase', {$cond: [{$gt: ['$quantity', 0]}, 0, 1]}, 2]},
    variantOrder: {$indexOfArray: [{$ifNull: ['$variant.memberIds', []]}, '$externalId']},
  }},
  {$sort: {variantRank: 1, variantOrder: 1, externalId: 1, _id: 1}},
  {$group: {_id: identity, product: {$first: '$$ROOT'}}},
  {$replaceWith: '$product'},
];

module.exports = {variantsEnabled, variantsVersion, pinVariants, identity, groupDto, collapseVariants};
