const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const text = (value, max) => typeof value === 'string' && value.length <= max;
const id = value => text(value, 200) && value.trim().length > 0;
const revision = value => Number.isSafeInteger(value) && value > 0 && value < Number.MAX_SAFE_INTEGER;

// Validate exact JSON types before Mongoose can cast them or any storage is read.
function validDraftPatch(draft) {
  if (!fields(draft, ['name', 'description', 'categoryId', 'attributes', 'gallery'])
    || !Object.keys(draft).length) return false;
  if (Object.hasOwn(draft, 'name') && !text(draft.name, 300)) return false;
  if (Object.hasOwn(draft, 'description') && !text(draft.description, 20000)) return false;
  if (Object.hasOwn(draft, 'categoryId') && draft.categoryId !== null && !id(draft.categoryId)) return false;
  if (Object.hasOwn(draft, 'attributes')) {
    if (!Array.isArray(draft.attributes) || draft.attributes.length > 100) return false;
    if (!draft.attributes.every(attribute => fields(attribute, ['definitionId', 'type', 'value'])
      && id(attribute.definitionId) && Object.hasOwn(attribute, 'value')
      && ((attribute.type === 'text' && text(attribute.value, 1000))
        || (attribute.type === 'enum' && id(attribute.value))
        || (attribute.type === 'number' && typeof attribute.value === 'number' && Number.isFinite(attribute.value))
        || (attribute.type === 'bool' && typeof attribute.value === 'boolean')))) return false;
    if (new Set(draft.attributes.map(attribute => attribute.definitionId)).size !== draft.attributes.length) return false;
  }
  if (Object.hasOwn(draft, 'gallery')) {
    if (!Array.isArray(draft.gallery) || draft.gallery.length > 20) return false;
    if (!draft.gallery.every(asset => fields(asset, ['assetId', 'alt']) && id(asset.assetId)
      && (asset.alt === undefined || text(asset.alt, 300)))) return false;
    if (new Set(draft.gallery.map(asset => asset.assetId)).size !== draft.gallery.length) return false;
  }
  return true;
}

module.exports = {fields, id, revision, validDraftPatch};
