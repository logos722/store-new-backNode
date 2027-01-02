const mongoose = require('mongoose');
const {CatalogState, ProductCard, ImportJob} = require('../models/catalog-storage.model');
const References = require('../models/catalog-references.model');
const VariantGroup = require('../models/variant-group.model');

const INTERVAL_MS = 2000;
const BATCH_SIZE = 100;
const writeOptions = {writeConcern: {w: 'majority'}, maxTimeMS: 5000};
const pendingState = {_id: 'catalog', schemaVersion: 2, invalidation: 'pending'};
const pendingReferences = {_id: 'catalog', invalidation: 'pending'};
const pendingPublications = {schemaVersion: 2, publicationInvalidation: 'pending'};
const pendingImports = {schemaVersion: 2, state: 'applied', 'result.invalidation': 'pending'};
const pendingGroups = {invalidation: 'pending'};

// With public response caches disabled, there is no remote cache to purge. The
// durable acknowledgement records completion of the backend's no-store policy,
// not delivery to browsers. New frontend requests must use no-store/refetch too.
// Never remove publicationInvalidation: its existence participates in the token.
async function reconcileCatalogInvalidation({beforeAcknowledge = async () => {},
  signal = new AbortController().signal} = {}) {
  const acknowledge = async (model, filter, field, intent) => {
    signal.throwIfAborted();
    await beforeAcknowledge(intent);
    signal.throwIfAborted();
    return model.updateOne(filter, {$set: {[field]: 'complete'}}, writeOptions);
  };
  const state = await CatalogState.findOne(pendingState).select('catalogVersion activeImportId').maxTimeMS(5000).lean();
  if (state) {
    await acknowledge(CatalogState, {...pendingState, catalogVersion: state.catalogVersion,
      activeImportId: state.activeImportId}, 'invalidation', {source: 'erp', version: state.catalogVersion});
  }
  const registry = await References.findOne(pendingReferences).select('version').maxTimeMS(5000).lean();
  if (registry) {
    await acknowledge(References, {...pendingReferences, version: registry.version},
      'invalidation', {source: 'references', version: registry.version});
  }
  const cards = await ProductCard.find(pendingPublications).select('externalId published.revision')
    .sort({_id: 1}).limit(BATCH_SIZE).maxTimeMS(5000).lean();
  for (const card of cards) {
    await acknowledge(ProductCard, {...pendingPublications, _id: card._id,
      'published.revision': card.published.revision}, 'publicationInvalidation',
    {source: 'publication', id: card.externalId, version: card.published.revision});
  }
  const groups = await VariantGroup.find(pendingGroups).select('publicationRevision')
    .sort({_id: 1}).limit(BATCH_SIZE).maxTimeMS(5000).lean();
  for (const group of groups) {
    await acknowledge(VariantGroup, {...pendingGroups, _id: group._id,
      publicationRevision: group.publicationRevision}, 'invalidation',
    {source: 'variant-group', id: group._id, version: group.publicationRevision});
  }
  // Job results are durable history, including superseded ERP switches. Recovery
  // may finish an applying job after the state acknowledgement; revisit it here.
  const jobs = await ImportJob.find(pendingImports).select('result')
    .sort({_id: 1}).limit(BATCH_SIZE).maxTimeMS(5000).lean();
  for (const job of jobs) {
    await acknowledge(ImportJob, {...pendingImports, _id: job._id,
      'result.catalogVersion': job.result.catalogVersion,
      'result.activeImportId': job.result.activeImportId}, 'result.invalidation',
    {source: 'import', id: job._id, version: job.result.catalogVersion});
  }
}

async function getCatalogFreshness() {
  const [erp, references, publications, imports, variantGroups] = await Promise.all([
    CatalogState.countDocuments(pendingState).maxTimeMS(5000),
    References.countDocuments(pendingReferences).maxTimeMS(5000),
    ProductCard.countDocuments(pendingPublications).maxTimeMS(5000),
    ImportJob.countDocuments(pendingImports).maxTimeMS(5000),
    VariantGroup.countDocuments(pendingGroups).maxTimeMS(5000),
  ]);
  const pending = {erp, references, publications, imports, variantGroups};
  return {contractVersion: 1, policy: 'no-store', scope: 'backend',
    invalidation: Object.values(pending).some(Boolean) ? 'pending' : 'complete', pending};
}

function startCatalogInvalidationWorker({run = reconcileCatalogInvalidation,
  ready = () => mongoose.connection.readyState === 1,
  reportError = () => console.error('Catalog invalidation failed; pending intents will be retried'),
  intervalMs = INTERVAL_MS} = {}) {
  const controller = new AbortController();
  let active;
  const tick = () => {
    if (active || controller.signal.aborted || !ready()) return;
    active = Promise.resolve().then(() => run({signal: controller.signal}))
      .catch(() => {if (!controller.signal.aborted) reportError();})
      .finally(() => {active = null;});
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    controller.abort();
    await active;
  };
}

module.exports = {reconcileCatalogInvalidation, getCatalogFreshness, startCatalogInvalidationWorker};
