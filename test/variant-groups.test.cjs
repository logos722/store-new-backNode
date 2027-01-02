const {test} = require('node:test');
const assert = require('node:assert/strict');
const {draftInput, mutationInput} = require('../services/variant-groups');

const draft = () => ({name: ' Краны ', option: {name: ' Диаметр ', unit: ' мм '},
  members: [{id: 'p', label: ' 20 '}, {id: 'q', label: '25'}]});

test('variant snapshots validate exact types, trimmed limits and normalized uniqueness', () => {
  assert.deepEqual(draftInput(draft()), {name: 'Краны', option: {name: 'Диаметр', unit: 'мм'},
    members: [{id: 'p', label: '20'}, {id: 'q', label: '25'}]});
  assert.deepEqual(draftInput({name: '', option: {name: ''}, members: []}),
    {name: '', option: {name: '', unit: null}, members: []});
  for (const value of [null, [], {}, {...draft(), name: 1}, {...draft(), option: []},
    {...draft(), members: null}, {...draft(), price: 1}, {...draft(), members: [{id: 'p', label: false}]},
    {...draft(), members: [{id: 'p', label: 'x', claim: true}]}]) {
    assert.throws(() => draftInput(value), {code: 'INVALID_BODY', status: 400});
  }
  for (const value of [{...draft(), name: 'x'.repeat(301)}, {...draft(), option: {name: 'x'.repeat(101)}},
    {...draft(), option: {name: '', unit: 'x'.repeat(31)}},
    {...draft(), members: [{id: 'p', label: 'x'.repeat(81)}]},
    {...draft(), members: [{id: 'p', label: 'x'}, {id: 'p', label: 'y'}]},
    {...draft(), members: [{id: 'p', label: 'Красный  кран'}, {id: 'q', label: 'красный\tКРАН'}]},
    {...draft(), members: [{id: ' p', label: 'x'}]}, {...draft(), members: [{id: 'p', label: ' '}]},
    {...draft(), members: Array.from({length: 33}, (_, i) => ({id: String(i), label: String(i)}))}]) {
    assert.throws(() => draftInput(value), error => error.code === 'VALIDATION_FAILED'
      && error.status === 422 && error.fields[0].path.startsWith('draft.'));
  }
  for (const operation of ['save', 'publish', 'unpublish']) {
    for (const revision of [undefined, '1', 0, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => mutationInput({revision, ...(operation === 'save' ? {draft: draft()} : {})}, operation),
        {code: 'INVALID_BODY'});
    }
  }
});
