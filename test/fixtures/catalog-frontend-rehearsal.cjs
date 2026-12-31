const fs = require('node:fs');
const path = require('node:path');
const {createRequire} = require('node:module');
const assert = require('node:assert/strict');

// Optional read-only contract check against a real frontend checkout. Transpile
// its modules in memory; no frontend files, build output or dependencies change.
async function checkFrontend(t, root, base, {
  productId = 'legacy-a', slug = 'truba-old', otherSlug = 'legacy-b', price = 12.5, availability = 'on_request',
} = {}) {
  const requireFrontend = createRequire(path.join(root, 'package.json'));
  const ts = requireFrontend('typescript');
  const loaded = new Map();
  const originalFetch = global.fetch;
  const previousStorage = Object.getOwnPropertyDescriptor(global, 'localStorage');
  const storage = new Map([['cart-storage', JSON.stringify({state: {items: [
    {id: productId, slug, name: 'Старая корзина', price: 1, stock: 99, quantity: 7},
  ]}, version: 0})]]);
  Object.defineProperty(global, 'localStorage', {configurable: true, value: {
    getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key),
  }});
  const mockFetch = t.mock.method(global, 'fetch', (input, options) => originalFetch(new URL(input, base), options));
  function load(relative) {
    const file = path.join(root, relative);
    if (loaded.has(file)) return loaded.get(file);
    const output = ts.transpileModule(fs.readFileSync(file, 'utf8'), {compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    }, fileName: file}).outputText;
    const exports = {};
    loaded.set(file, exports);
    new Function('exports', 'require', output)(exports, name => {
      if (name === '@/shared/utils/getApiUrl') return {getApiUrl: () => base};
      if (name === 'react') return {...requireFrontend(name), cache: operation => operation};
      if (name.startsWith('@/')) return load(`src/${name.slice(2)}.ts`);
      if (name.startsWith('.')) return load(path.relative(root, path.resolve(path.dirname(file), name)) + '.ts');
      return requireFrontend(name);
    });
    return exports;
  }
  try {
    const {useCartStore} = load('src/stores/useCartStore.ts');
    const refresh = load('src/shared/api/refreshSavedProducts.ts');
    const request = {items: [{id: productId, quantity: 7}], customerInfo: {name: 'Fixture', email: 'fixture@example.invalid', phone: '79990000000', city: 'Fixture', privacyConsent: true}};
    await refresh.refreshSavedProducts('cart');
    assert.equal(useCartStore.getState().items[0].quantity, 7);
    assert.equal(useCartStore.getState().items[0].price, price);
    assert.equal(useCartStore.getState().items[0].availability, availability);
    await refresh.prepareNewCartOrder(request);
    const sitemap = await load('src/app/sitemap.xml/route.ts').GET();
    assert.equal(sitemap.status, 200);
    assert.equal(sitemap.headers.get('cache-control'), 'no-store');
    assert.match(sitemap.headers.get('content-type'), /application\/xml/);
    const {parseStringPromise} = require('xml2js');
    const xml = await parseStringPromise(await sitemap.text());
    const paths = xml.urlset.url.map(item => new URL(item.loc[0]).pathname);
    assert.ok(paths.includes('/catalog/PVC'));
    assert.ok(paths.includes(`/product/${encodeURIComponent(slug)}`));
    assert.ok(paths.includes(`/product/${encodeURIComponent(otherSlug)}`));
    assert.equal(paths.filter(value => value === `/product/${encodeURIComponent(slug)}`).length, 1);
    return {cart: true, sitemap: true};
  } finally {
    mockFetch.mock.restore();
    if (previousStorage) Object.defineProperty(global, 'localStorage', previousStorage);
    else delete global.localStorage;
  }
}
module.exports = {checkFrontend};
