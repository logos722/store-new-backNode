const {host} = require('../constants/url');

function createMediaReader() {
  return {async pin() {
    // Resolve only the published gallery, preserving its order and alt text. Asset
    // ownership is checked again by delivery; no storage/author metadata enters DTO.
    return {stages: [
      {$lookup: {
        from: 'media_assets',
        let: {ids: '$published.content.gallery.assetId', owner: '$externalId'},
        pipeline: [{$match: {$expr: {$and: [
          {$in: ['$_id', '$$ids']}, {$eq: ['$productExternalId', '$$owner']},
        ]}}}, {$project: {_id: 1}}],
        as: 'resolvedMedia',
      }},
      {$set: {gallery: {$cond: [
        {$eq: [{$size: '$resolvedMedia'}, {$size: '$published.content.gallery'}]},
        {$map: {input: '$published.content.gallery', as: 'asset', in: {
          id: '$$asset.assetId', url: {$concat: [{$literal: `${host}/api/media/`}, '$$asset.assetId']}, alt: '$$asset.alt',
        }}}, null,
      ]}}},
      {$unset: 'resolvedMedia'},
    ]};
  }};
}
module.exports = {createMediaReader};
