// parseGeometry.js
import path from 'path';
import shp from 'shpjs';
import JSZip from 'jszip';
import { DOMParser } from 'xmldom';
import * as toGeoJSON from '@tmcw/togeojson';
import * as turf from '@turf/turf';

/**
 * Remove coordenadas Z e trunca casas decimais
 */
function stripZAndTruncate(geometry, digits = 6) {
  if (!geometry || !geometry.coordinates) {
    throw new Error('❌ Geometria não encontrada ou malformada no arquivo.');
  }

  const truncate = n => parseFloat(n.toFixed(digits));
  const strip = coords =>
    Array.isArray(coords[0])
      ? coords.map(strip)
      : coords.slice(0, 2).map(truncate);

  return {
    ...geometry,
    coordinates: strip(geometry.coordinates)
  };
}

/**
 * Une múltiplas feições em uma única geometria com `turf.union` (apenas polígonos)
 */
function mergeGeometries(features) {
  const polygons = features
    .filter(f => f.geometry && (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon'));

  if (polygons.length === 0) {
    throw new Error('❌ Nenhuma geometria do tipo Polígono encontrada.');
  }

  let merged = polygons[0];
  for (let i = 1; i < polygons.length; i++) {
    try {
      merged = turf.union(merged, polygons[i]);
    } catch (err) {
      console.warn(`⚠️ Erro ao unir feições: ${err.message}`);
    }
  }

  return merged.geometry;
}

/**
 * Extrai e simplifica a geometria de arquivos .zip, .kml, .kmz, .geojson ou .json
 */
export async function parseUploadedGeometry(fileBuffer, fileName) {
  const ext = path.extname(fileName).toLowerCase();
  let features = [];

  if (ext === '.zip') {
    const geojson = await shp(fileBuffer);
    if (!geojson || !geojson.features || geojson.features.length === 0) {
      throw new Error('❌ Nenhuma feição encontrada no Shapefile.');
    }
    features = geojson.features;
  }

  if (ext === '.kml' || ext === '.kmz') {
    let kmlText = '';
    if (ext === '.kmz') {
      const zip = await JSZip.loadAsync(fileBuffer);
      const kmlFile = Object.keys(zip.files).find(f => f.toLowerCase().endsWith('.kml'));
      if (!kmlFile) throw new Error('❌ KMZ não contém arquivo KML.');
      kmlText = await zip.files[kmlFile].async('text');
    } else {
      kmlText = fileBuffer.toString();
    }

    const dom = new DOMParser().parseFromString(kmlText, 'text/xml');
    const converted = toGeoJSON.kml(dom);

    if (!converted || !converted.features || converted.features.length === 0) {
      throw new Error('❌ Nenhuma feição encontrada no KML/KMZ.');
    }
    features = converted.features;
  }

  if (ext === '.geojson' || ext === '.json') {
    const jsonText = fileBuffer.toString();
    const geojson = JSON.parse(jsonText);

    if (!geojson || !geojson.features || geojson.features.length === 0) {
      throw new Error('❌ Nenhuma feição encontrada no GeoJSON.');
    }

    features = geojson.features;
  }

  if (features.length === 0) {
    throw new Error('❌ Formato não suportado ou feições vazias.');
  }

  // Unir múltiplas feições em uma geometria e simplificar
  const mergedGeometry = mergeGeometries(features);
  const simplified = turf.simplify({ type: 'Feature', geometry: mergedGeometry }, {
    tolerance: 0.0001,
    highQuality: false
  });

  return stripZAndTruncate(simplified.geometry);
}
