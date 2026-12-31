const {createRequire} = require('node:module');
const requireApp = createRequire('/app/package.json');
const mongoose = requireApp('mongoose');
const fs = require('node:fs/promises');
const {randomUUID, createHash} = require('node:crypto');
const {ProductCard, ProductErp, CatalogState, ImportJob} = requireApp('./models/catalog-storage.model');

async function seed() {
  await requireApp('./services/catalog-storage').prepareCatalogStorage();
  const {item: category} = await requireApp('./services/catalog-references').mutateReferences('categories', 'create', undefined,
    {name: 'Fixture', slug: 'fixture', parentId: null, sortOrder: 0, active: true}, 'fixture');
  const asset = randomUUID();
  await fs.mkdir(`/var/lib/gelion/media/${asset}`);
  await fs.writeFile(`/var/lib/gelion/media/${asset}/image`, 'media-fixture');
  await requireApp('./models/media-asset.model').create({_id: asset, productExternalId: 'published', storageKey: `${asset}/image`,
    mimeType: 'image/png', bytes: 13, width: 1, height: 1, createdAt: new Date(), createdBy: 'fixture'});
  for (const id of ['published', 'draft', 'missing']) {
    const content = {name: id, categoryId: category.id, gallery: id === 'published' ? [{assetId: asset, alt: 'Fixture'}] : []};
    await ProductCard.create({externalId: id, slug: `url-${id}`, draft: content,
      published: id === 'draft' ? null : {revision: 1, content, publishedAt: new Date(), publishedBy: 'fixture'},
      createdAt: new Date(), createdBy: 'fixture', updatedAt: new Date(), updatedBy: 'fixture'});
  }
  for (const importId of ['active', 'previous']) {
    await ProductErp.create({importId, externalId: 'published', sourceName: 'ERP fixture', price: 12.5,
      currency: 'RUB', quantity: 0, priceTypeId: 'retail', unit: 'шт', unitCode: '796'});
  }
  await CatalogState.create({activeImportId: 'active', previousImportId: 'previous', catalogVersion: 'fixture-v1'});
  const id = randomUUID();
  await fs.mkdir(`/var/lib/gelion/uploads/${id}`);
  await fs.writeFile(`/var/lib/gelion/uploads/${id}/archive.7z`, 'archive-fixture');
  await ImportJob.create({_id: id, state: 'uploaded', createdAt: new Date(), updatedAt: new Date(), createdBy: 'fixture',
    storageKey: id, archiveChecksum: createHash('sha256').update('archive-fixture').digest('hex')});
  await fs.writeFile('/app/public/images/legacy.jpg', 'legacy-fixture');
  await fs.writeFile('/app/data/import.xml', 'xml-fixture');
}

async function holdWorker() {
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  await requireApp('./services/import-worker').runImportOnce({signal: controller.signal, priceTypeId: 'retail',
    prepare: async (_job, {signal}) => {
      console.log('WORKER_CLAIMED');
      await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
      signal.throwIfAborted();
    }});
  const job = await ImportJob.findOne().lean();
  if (job.state !== 'uploaded' || job.leaseOwner) throw new Error('Worker failed graceful recovery');
  console.log('WORKER_DRAINED');
}

(async () => {
  await mongoose.connect(process.env.MONGO_URI, {autoIndex: false, autoCreate: false});
  try {
    if (process.argv[2] === 'seed') await seed();
    else if (process.argv[2] === 'hold-worker') await holdWorker();
    else throw new Error('Unknown fixture mode');
  } finally {await mongoose.disconnect();}
})().catch(error => {console.error(error); process.exitCode = 1;});
