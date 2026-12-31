const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const script=path.resolve(__dirname,'../seed-from-xml.js');
test('import requires explicit mode and validates files without database access', t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'gelion-import-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'data'));
  fs.mkdirSync(path.join(root,'public/images'),{recursive:true});
  const invoke=(args)=>spawnSync(process.execPath,[script,...args],{cwd:root,encoding:'utf8',env:{...process.env,MONGO_URI:'mongodb://127.0.0.1:1/unreachable',COMMERCE_ML_PRICE_TYPE_ID:'retail'},timeout:10000});
  assert.equal(invoke([]).status,1);
  const catalog=`<КоммерческаяИнформация><Классификатор><Свойства><Свойство><Ид>category</Ид><Наименование>Категория</Наименование></Свойство></Свойства></Классификатор><Каталог СодержитТолькоИзменения="false"><Товары><Товар><Ид>sku-1</Ид><Наименование>Товар</Наименование><Картинка>sample.jpg</Картинка><БазоваяЕдиница Код="796">шт</БазоваяЕдиница><Группы><Ид>group</Ид></Группы><ЗначенияРеквизитов><ЗначениеРеквизита><Наименование>Вес</Наименование><Значение>1</Значение></ЗначениеРеквизита><ЗначениеРеквизита><Наименование>Полное наименование</Наименование><Значение>Товар</Значение></ЗначениеРеквизита></ЗначенияРеквизитов></Товар></Товары></Каталог></КоммерческаяИнформация>`;
  const offers=`<КоммерческаяИнформация><ПакетПредложений СодержитТолькоИзменения="false"><Предложения><Предложение><Ид>sku-1</Ид><Количество>2</Количество><Цены><Цена><ИдТипаЦены>retail</ИдТипаЦены><ЦенаЗаЕдиницу>10</ЦенаЗаЕдиницу><Валюта>RUB</Валюта></Цена></Цены></Предложение></Предложения></ПакетПредложений></КоммерческаяИнформация>`;
  fs.writeFileSync(path.join(root,'data/import.xml'),catalog);
  fs.writeFileSync(path.join(root,'data/offers.xml'),offers);
  assert.equal(invoke(['--validate-only']).status,0,'ERP validation must not require images');
  fs.writeFileSync(path.join(root,'public/images/sample.jpg'),'fixture');
  const valid=invoke(['--validate-only']);
  assert.equal(valid.status,0,valid.stderr);
  assert.match(valid.stdout,/Validated 1 products/);
  fs.writeFileSync(path.join(root,'data/offers.xml'),offers.replace('>10<','>-1<'));
  assert.equal(invoke(['--validate-only']).status,1,'negative price must reject import');
});

test('validate-only and module import never load Mongo even for valid XML', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gelion-xml-no-mongo-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, 'data'));
  for (const file of ['import.xml', 'offers.xml']) {
    fs.copyFileSync(path.join(__dirname, 'fixtures/commerceml', file), path.join(root, 'data', file));
  }
  const trap = path.join(root, 'no-mongo.cjs');
  fs.writeFileSync(trap, "const Module = require('node:module'); const load = Module._load; Module._load = function(id, ...args) { if (id === 'mongoose') throw new Error('MONGO_LOADED'); return load.call(this, id, ...args); };");
  const invoke = args => spawnSync(process.execPath, ['--require', trap, ...args], {
    cwd: root, encoding: 'utf8', timeout: 10000,
    env: {...process.env, COMMERCE_ML_PRICE_TYPE_ID: '', MONGO_URI: 'mongodb://127.0.0.1:1/unreachable'},
  });
  const imported = invoke(['-e', 'require(' + JSON.stringify(script) + ')']);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, '');
  const result = invoke([script, '--validate-only', '--price-type-id', 'retail']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Validated 1 products/);
  const unconfigured = invoke([script, '--validate-only']);
  assert.equal(unconfigured.status, 1);
  assert.match(unconfigured.stdout, /configuration/);
  assert.doesNotMatch(unconfigured.stderr, /MONGO_LOADED/);
  fs.writeFileSync(path.join(root, 'data/offers.xml'), '<broken>');
  const replacement = invoke([script, '--replace-catalog', '--price-type-id', 'retail']);
  assert.equal(replacement.status, 1);
  assert.match(replacement.stderr, /LEGACY_REPLACEMENT_DISABLED/);
  assert.doesNotMatch(replacement.stderr, /MONGO_LOADED/);
  const invalid = invoke([script, '--validate-only', '--price-type-id', 'retail']);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /INVALID_XML/);
  assert.doesNotMatch(invalid.stderr, /MONGO_LOADED/);
});
