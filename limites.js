// limites.js — limites de uso das análises (aplicados no servidor: não dá para contornar pelo navegador).
// Mesma regra do MonitorGEO:
//
//   1. Área máxima por análise: 20.000 ha (LIMITE_AREA_HA). Acima disso a requisição é recusada (HTTP 422).
//   2. Áreas diferentes por IP por dia: 5 (LIMITE_AREAS_DIA). Repetir análises na mesma área (outra altura,
//      edifícios atingidos, download do GeoTIFF) não conta de novo; a 6ª área diferente no dia é recusada
//      (HTTP 429). O dia vira à meia-noite de Brasília.
//
// O controle fica só na memória do servidor (zera quando o serviço reinicia): nada é gravado em disco.

import crypto from 'crypto';

export const AREA_MAX_HA = Number(process.env.LIMITE_AREA_HA) || 20000;
export const AREAS_POR_DIA = Number(process.env.LIMITE_AREAS_DIA) || 5;
const MAX_VERTICES = 20000;

// Rotas que recebem a área de estudo e rodam no Earth Engine
const ROTAS_LIMITADAS = new Set(['/analyze-hand', '/analyze-buildings', '/export-flood']);

const RAIO_TERRA = 6378137; // m (WGS84), o mesmo do Turf usado na tela

// Área geodésica de um anel (lista de [lon, lat]) em m², pela fórmula esférica de Chamberlain & Duquette (2007)
function areaAnel(anel) {
  const n = anel.length;
  if (n < 3) return 0;
  let soma = 0;
  for (let i = 0; i < n; i += 1) {
    const [lon1, lat1] = anel[i];
    const [lon2, lat2] = anel[(i + 1) % n];
    soma += ((lon2 - lon1) * Math.PI / 180) * (2 + Math.sin(lat1 * Math.PI / 180) + Math.sin(lat2 * Math.PI / 180));
  }
  return Math.abs(soma * RAIO_TERRA * RAIO_TERRA / 2);
}

// Área em hectares de Polygon ou MultiPolygon (anel externo menos os buracos)
export function areaHa(g) {
  const poligonos = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  let m2 = 0;
  poligonos.forEach((aneis) => {
    aneis.forEach((anel, i) => { m2 += i === 0 ? areaAnel(anel) : -areaAnel(anel); });
  });
  return Math.max(0, m2) / 10000;
}

function normalizarGeometria(g) {
  if (g && g.type === 'Feature') g = g.geometry;
  if (g && g.type === 'FeatureCollection' && Array.isArray(g.features) && g.features.length === 1) g = g.features[0].geometry;
  return g;
}

// Estrutura, faixa das coordenadas e número de vértices
function validar(g) {
  if (!g || !['Polygon', 'MultiPolygon'].includes(g.type) || !Array.isArray(g.coordinates)) return false;
  const poligonos = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  let vertices = 0;
  for (const aneis of poligonos) {
    if (!Array.isArray(aneis) || !aneis.length) return false;
    for (const anel of aneis) {
      if (!Array.isArray(anel) || anel.length < 4) return false;
      for (const p of anel) {
        if (!Array.isArray(p) || p.length < 2) return false;
        const [lon, lat] = p;
        if (!Number.isFinite(lon) || !Number.isFinite(lat) || lon < -180 || lon > 180 || lat < -90 || lat > 90) return false;
        vertices += 1;
        if (vertices > MAX_VERTICES) return false;
      }
    }
  }
  return true;
}

// Mesma área = mesma impressão digital (coordenadas arredondadas a ~1 m)
function impressao(g) {
  const arred = (v) => (Array.isArray(v) ? v.map(arred) : Math.round(v * 1e5) / 1e5);
  return crypto.createHash('sha1').update(JSON.stringify([g.type, arred(g.coordinates)])).digest('hex');
}

// IP real do visitante: no Render o tráfego passa pela Cloudflare, que informa o IP em CF-Connecting-IP
function ipDe(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return String(cf).trim();
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket.remoteAddress || 'desconhecido';
}

const diaDeBrasilia = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());

let diaAtual = diaDeBrasilia();
const areasPorIp = new Map(); // ip → Set(impressões das áreas usadas hoje)

function registrarArea(ip, id) {
  const hoje = diaDeBrasilia();
  if (hoje !== diaAtual) { areasPorIp.clear(); diaAtual = hoje; }
  let usadas = areasPorIp.get(ip);
  if (!usadas) { usadas = new Set(); areasPorIp.set(ip, usadas); }
  if (usadas.has(id)) return { ok: true, usadas: usadas.size };
  if (usadas.size >= AREAS_POR_DIA) return { ok: false, usadas: usadas.size };
  usadas.add(id);
  return { ok: true, usadas: usadas.size };
}

const fmtHa = (v) => v.toLocaleString('pt-BR', { maximumFractionDigits: 0 });

export function limitesDeUso(req, res, next) {
  if (req.method !== 'POST' || !ROTAS_LIMITADAS.has(req.path)) return next();

  const g = normalizarGeometria(req.body && req.body.geometry);
  if (!validar(g)) {
    return res.status(400).json({ codigo: 'GEOMETRIA_INVALIDA',
      error: 'Área inválida: desenhe ou carregue um polígono.' });
  }
  const ha = areaHa(g);
  if (ha > AREA_MAX_HA) {
    return res.status(422).json({ codigo: 'AREA_GRANDE', areaHa: Math.round(ha), limiteHa: AREA_MAX_HA,
      error: `A área tem ${fmtHa(ha)} ha e o limite é ${fmtHa(AREA_MAX_HA)} ha. Área muito grande: não será possível realizar a análise.` });
  }
  const uso = registrarArea(ipDe(req), impressao(g));
  if (!uso.ok) {
    return res.status(429).json({ codigo: 'LIMITE_DIARIO', limite: AREAS_POR_DIA,
      error: `Limite diário atingido: são permitidas até ${AREAS_POR_DIA} áreas diferentes por dia. Você ainda pode repetir análises nas áreas já usadas hoje; novas áreas, amanhã.` });
  }
  res.set('X-Areas-Usadas-Hoje', `${uso.usadas}/${AREAS_POR_DIA}`);
  req.body.geometry = g;
  return next();
}
