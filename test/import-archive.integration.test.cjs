const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {extractArchive} = require('../services/import-archive');

const executable = process.env.TEST_7Z_PATH;
test('real 7z: XML-only, nested photos, budgets, corrupt/foreign/encrypted archives and Linux links/paths',
  {skip: !executable && 'Set TEST_7Z_PATH to an absolute 7z/7zz executable'}, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ac06-7z-'));
    t.after(() => fs.rm(root, {recursive: true, force: true}));
    const source = path.join(root, 'source');
    await fs.mkdir(source);
    for (const name of ['import.xml', 'offers.xml']) {
      await fs.copyFile(path.join(__dirname, 'fixtures/commerceml', name), path.join(source, name));
    }
    const make = (name, args = ['.'], options = []) => {
      const archive = path.join(root, name + '.7z');
      execFileSync(executable, ['a', '-t7z', ...options, archive, ...args], {cwd: source, stdio: 'pipe'});
      return archive;
    };
    const limits = {executable, files: 10000, extractedBytes: 300 * 1024 ** 2, reserveBytes: 1};
    let outputId = 0;
    const extract = (archive, overrides = {}, signal = new AbortController().signal, options = {}) =>
      extractArchive(archive, path.join(root, `out-${++outputId}`), {...limits, ...overrides}, signal, options);
    const valid = make('valid');
    const report = await extract(valid);
    assert.equal(report.files, 2);
    assert.equal(await fs.readFile(path.join(root, 'out-1/import.xml'), 'utf8'),
      await fs.readFile(path.join(source, 'import.xml'), 'utf8'));
    await assert.rejects(extract(valid, {files: 1}), {code: 'IMPORT_LIMIT_EXCEEDED'});
    await assert.rejects(extract(valid, {extractedBytes: 1}), {code: 'IMPORT_LIMIT_EXCEEDED'});
    await assert.rejects(extract(valid, {reserveBytes: Number.MAX_SAFE_INTEGER}), {code: 'IMPORT_DISK_FULL'});
    const controller = new AbortController();
    const pending = extract(valid, {}, controller.signal);
    controller.abort(Object.assign(new Error('timeout'), {code: 'IMPORT_TIMEOUT'}));
    await assert.rejects(pending, {code: 'IMPORT_TIMEOUT'});
    const foreign = path.join(root, 'foreign.7z');
    await fs.writeFile(foreign, 'PK\x03\x04not a 7z');
    await assert.rejects(extract(foreign), {code: 'UNSUPPORTED_FORMAT'});
    await assert.rejects(extract(make('encrypted', ['.'], ['-pfixture-password'])), {code: 'IMPORT_UNSAFE_ENTRY'});
    await fs.mkdir(path.join(source, 'import_files/nested'), {recursive: true});
    await fs.writeFile(path.join(source, 'import_files/nested/photo.jpg'), 'fixture-photo');
    assert.equal((await extract(make('photos'))).files, 3);
    await t.test('ERP mode extracts only XML while validating and budgeting every photo', async () => {
      const archive = make('xml-only-photos');
      const xmlOnly = {xmlOnly: true};
      const result = await extract(archive, {}, new AbortController().signal, xmlOnly);
      assert.equal(result.files, 3); // Complete manifest metadata, not only selected members.
      assert.deepEqual((await fs.readdir(path.join(root, `out-${outputId}`))).sort(), ['import.xml', 'offers.xml']);
      const xmlBytes = (await fs.stat(path.join(source, 'import.xml'))).size +
        (await fs.stat(path.join(source, 'offers.xml'))).size;
      await assert.rejects(extract(archive, {extractedBytes: xmlBytes}, new AbortController().signal, xmlOnly),
        {code: 'IMPORT_LIMIT_EXCEEDED'});
      await fs.writeFile(path.join(source, 'unexpected.txt'), 'unsafe');
      await assert.rejects(extract(make('xml-only-unsafe'), {}, new AbortController().signal, xmlOnly),
        {code: 'IMPORT_UNEXPECTED_FILE'});
      await fs.unlink(path.join(source, 'unexpected.txt'));
    });
    await t.test('1cbitrix layout extracts its own XML/media and rejects mixed roots', async () => {
      await fs.mkdir(path.join(source, '1cbitrix'));
      for (const name of ['import.xml', 'offers.xml', 'import_files']) {
        await fs.rename(path.join(source, name), path.join(source, '1cbitrix', name));
      }
      const wrapped = make('wrapped');
      const result = await extract(wrapped);
      assert.equal(result.root, '1cbitrix');
      assert.equal(result.files, 3);
      const output = path.join(root, `out-${outputId}`);
      assert.equal(await fs.readFile(path.join(output, result.root, 'import.xml'), 'utf8'),
        await fs.readFile(path.join(source, '1cbitrix/import.xml'), 'utf8'));
      assert.equal(await fs.readFile(path.join(output, result.root, 'import_files/nested/photo.jpg'), 'utf8'), 'fixture-photo');
      const xmlResult = await extract(wrapped, {}, new AbortController().signal, {xmlOnly: true});
      assert.deepEqual((await fs.readdir(path.join(root, `out-${outputId}`, xmlResult.root))).sort(),
        ['import.xml', 'offers.xml']);
      await fs.copyFile(path.join(source, '1cbitrix/import.xml'), path.join(source, 'import.xml'));
      await assert.rejects(extract(make('mixed')), {code: 'IMPORT_AMBIGUOUS_ROOT'});
      await fs.unlink(path.join(source, 'import.xml'));
      if (process.platform !== 'win32') {
        await fs.symlink('../../outside', path.join(source, '1cbitrix/import_files/link'));
        await assert.rejects(extract(make('wrapped-link', ['.'], ['-snl'])), {code: 'IMPORT_UNSAFE_ENTRY'});
        await assert.rejects(extract(make('wrapped-link-xml', ['.'], ['-snl']), {},
          new AbortController().signal, {xmlOnly: true}), {code: 'IMPORT_UNSAFE_ENTRY'});
        await fs.unlink(path.join(source, '1cbitrix/import_files/link'));
      }
      for (const name of ['import.xml', 'offers.xml', 'import_files']) {
        await fs.rename(path.join(source, '1cbitrix', name), path.join(source, name));
      }
      await fs.rmdir(path.join(source, '1cbitrix'));
    });
    await fs.writeFile(path.join(source, 'unexpected.txt'), 'unexpected');
    await assert.rejects(extract(make('unexpected')), {code: 'IMPORT_UNEXPECTED_FILE'});
    await fs.unlink(path.join(source, 'unexpected.txt'));
    // A genuine truncated 7z must not be accepted just because its signature matches.
    const corrupt = path.join(root, 'corrupt.7z');
    const original = await fs.readFile(valid);
    await fs.writeFile(corrupt, original.subarray(0, original.length - 10));
    await assert.rejects(extract(corrupt), {code: 'IMPORT_INVALID'});
    if (process.platform !== 'win32') {
      await t.test('Linux symlink and absolute path entries are rejected before creating extracted files', async () => {
        await fs.symlink('../../outside', path.join(source, 'import_files/link'));
        await assert.rejects(extract(make('symlink', ['.'], ['-snl'])), {code: 'IMPORT_UNSAFE_ENTRY'});
        await fs.unlink(path.join(source, 'import_files/link'));
        const absolute = make('absolute', [path.join(source, 'import.xml'), path.join(source, 'offers.xml')], ['-spf']);
        await assert.rejects(extract(absolute), {code: 'IMPORT_UNSAFE_PATH'});
        await assert.rejects(fs.access(path.join(root, 'outside')));
      });
    }
  });
