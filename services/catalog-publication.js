// Publication intent lives in the same document/CAS as the published snapshot.
// AC-20 can acknowledge it by externalId + published.revision, without replaying publish.
async function publicationVersion(model) {
  const [result] = await model.aggregate([
    {$match: {schemaVersion: 2, publicationInvalidation: {$exists: true}, 'published.revision': {$gte: 1}}},
    {$group: {_id: null, revision: {$sum: {$toDecimal: '$published.revision'}}}},
  ]);
  return result ? String(result.revision) : null;
}

function catalogVersion(state, registry, publication) {
  const parts = [state.catalogVersion];
  if (registry.version) parts.push(registry.version);
  if (publication !== null) parts.push(`publication:${publication}`);
  return parts.length === 1 ? parts[0] : JSON.stringify(parts);
}

module.exports = {publicationVersion, catalogVersion};
