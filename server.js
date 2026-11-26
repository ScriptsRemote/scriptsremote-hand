// server.js
import express from 'express';
import cors from 'cors';
import fileUpload from 'express-fileupload';
import { parseUploadedGeometry } from './parseGeometry.js';
import path from 'path';
import { authenticateEE, ee } from './gee.js';
import nodemailer from 'nodemailer';
import { limitesDeUso } from './limites.js';

// Variáveis de ambiente: ver .env.example. No computador são lidas do .env;
// no Render vêm do painel (Environment). Credenciais nunca ficam no código.
try { process.loadEnvFile(); } catch { /* sem .env: usa as variáveis da nuvem */ }

const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const ACCESS_EMAIL_TO = process.env.ACCESS_EMAIL_TO || SMTP_USER;

const transporter = SMTP_USER && SMTP_PASS
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT) || 587,
      secure: false, // STARTTLS
      auth: { user: SMTP_USER, pass: SMTP_PASS } // senha de app do Gmail, não a senha normal
    })
  : null;

if (!transporter) console.warn('[aviso] SMTP_USER / SMTP_PASS não definidas: os acessos não serão enviados por e-mail.');

function sendAccessEmail(name, email) {
  if (!transporter) return;
  const mailOptions = {
    from: SMTP_USER,
    to: ACCESS_EMAIL_TO,
    subject: 'Novo acesso à plataforma HAND',
    text: `Nome: ${name}\nEmail: ${email}\nData: ${new Date().toLocaleString()}`
  };

  transporter.sendMail(mailOptions, function (error, info) {
    if (error) {
      console.error('Erro ao enviar e-mail:', error);
    } else {
      console.log('E-mail enviado:', info.response);
    }
  });
}


const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(fileUpload());
app.use(express.static('public'));

// Limites de uso das análises: área até 20.000 ha e até 5 áreas diferentes por IP por dia (limites.js)
app.use(limitesDeUso);

// Ping externo (UptimeRobot a cada ~10 min, somente para o Render): mantém o
// serviço acordado no plano grátis. Não chama o GEE nem envia e-mail.
const health = (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true });
};
app.get('/healthz', health);
app.get('/health', health); // compatibilidade com o endereço antigo

await authenticateEE();
console.log('GEE autenticado com sucesso');

// Água permanente: JRC Global Surface Water v1.4 (1984–2021), banda "transition", classes
// 1 (permanente) e 2 (nova permanente) = água o ano todo no fim da série. O HAND é 0 no próprio
// leito, então rios, lagos e represas entrariam como "inundáveis": eles saem da mancha e são
// mostrados à parte.
const JRC_ID = 'JRC/GSW1_4/GlobalSurfaceWater';
const aguaPermanente = () => ee.Image(JRC_ID).select('transition').remap([1, 2], [1, 1]).rename('agua');

// Mancha inundável: HAND <= altura, fora da água permanente (1 = inundável, mascarado no resto)
function manchaInundavel(handValue) {
  const hand = ee.Image('users/gena/GlobalHAND/30m/hand-5000');
  return hand.lte(ee.Number(handValue)).and(aguaPermanente().unmask(0).not()).selfMask().rename('flood');
}

// Camada global de água permanente para o mapa (não depende da área, não conta nos limites de uso).
// O mapId é guardado por 1 hora para não pedir ao Earth Engine a cada visitante.
let cacheAgua = null;
app.get('/camada-agua', async (_req, res) => {
  try {
    if (!cacheAgua || Date.now() - cacheAgua.em > 3600e3) {
      const mapId = await aguaPermanente().selfMask().visualize({ palette: ['1d4ed8'] }).getMap();
      cacheAgua = { mapId, em: Date.now() };
    }
    res.json({ mapId: cacheAgua.mapId });
  } catch (err) {
    console.error('Erro ao gerar a camada JRC:', err);
    res.status(500).send('Erro ao carregar a água permanente');
  }
});

function truncateCoords(obj, digits = 6) {
  if (!obj || !obj.coordinates) return obj;
  const truncate = n => parseFloat(n.toFixed(digits));
  const walk = coords =>
    Array.isArray(coords[0])
      ? coords.map(walk)
      : coords.slice(0, 2).map(truncate);

  return {
    type: obj.type,
    coordinates: walk(obj.coordinates)
  };
}

app.post('/upload-geometry', async (req, res) => {
  try {
    const file = req.files?.file;
    if (!file) return res.status(400).send('Nenhum arquivo enviado.');

    const geometry = await parseUploadedGeometry(file.data, file.name);
    res.json({ geometry });
  } catch (err) {
    console.error('Erro upload:', err);
    res.status(500).send(err.message || 'Erro ao processar o arquivo.');
  }
});

app.post('/analyze-hand', async (req, res) => {
  try {
    const { geometry, handValue, name, email } = req.body;

    if (name && email) sendAccessEmail(name, email);

    if (!geometry || handValue === undefined) {
      return res.status(400).send('Geometria ou valor HAND ausente.');
    }

    const roi = ee.Geometry(truncateCoords(geometry)).simplify(50);

    const flooded = manchaInundavel(handValue).clip(roi);

    // Áreas em km² (30 m): mancha inundável e água permanente do JRC, na mesma passada
    const km2 = ee.Image.pixelArea().divide(1e6);
    const areaStats = ee.Image.cat([
      km2.updateMask(flooded).rename('flood'),
      km2.updateMask(aguaPermanente()).rename('agua'),
    ]).reduceRegion({
      reducer: ee.Reducer.sum(),
      geometry: roi,
      scale: 30,
      maxPixels: 1e13
    });

    const visParams = {
      min: 0,
      max: 1,
      palette: ['00000000', '00bfff']
    };

    const mapId = await flooded.visualize(visParams).getMap();
    const result = await areaStats.getInfo();

    const fmt = (v) => (Number.isFinite(v) ? v.toFixed(2) : '0.00');

    res.json({
      floodedArea_km2: fmt(result?.flood),
      waterArea_km2: fmt(result?.agua),
      mapId
    });

  } catch (err) {
    console.error('Erro na análise GEE:', err);
    res.status(500).send('Erro na análise GEE');
  }
});

app.post('/analyze-buildings', async (req, res) => {
  try {
    const { geometry, handValue } = req.body;
    if (!geometry || handValue === undefined) {
      return res.status(400).send('Parâmetros ausentes.');
    }

    const roi = ee.Geometry(truncateCoords(geometry)).simplify(50);

    const flooded = manchaInundavel(handValue).clip(roi);

    const buildings = ee.FeatureCollection("GOOGLE/Research/open-buildings/v3/polygons")
      .filterBounds(roi)
      .map(f => f.setGeometry(f.geometry().simplify(20))); // tolerância de 20 m

    // Marca edifícios com valor 1 se sobrepostos à água
    const floodedBuildings = flooded.reduceRegions({
      collection: buildings,
      reducer: ee.Reducer.sum(),
      scale: 30,
    });

    // Filtra edifícios com valor > 0 (intersectam com inundação)
    const affected = floodedBuildings.filter(ee.Filter.gt('sum', 0));

    const totalCount = await affected.size().getInfo();

    // Limita a 5000 para visualização
    const limited = affected.limit(5000);
    const geojson = await limited.getInfo();

    res.json({
      buildingsAffected: totalCount,
      features: geojson.features
    });

  } catch (err) {
    console.error('Erro ao calcular edifícios atingidos:', err);
    res.status(500).send('Erro no GEE');
  }
});


app.post('/export-flood', async (req, res) => {
  try {
    const { geometry, handValue } = req.body;
    if (!geometry || handValue === undefined) {
      return res.status(400).send('Geometria ou valor HAND ausente.');
    }

    const truncate = n => parseFloat(n.toFixed(6));
    const walk = coords =>
      Array.isArray(coords[0])
        ? coords.map(walk)
        : coords.slice(0, 2).map(truncate);

    const roi = ee.Geometry({
      type: geometry.type,
      coordinates: walk(geometry.coordinates)
    });

    const flooded = manchaInundavel(handValue).clip(roi);

    const exportFlood = (scale) => {
      return flooded
        .multiply(ee.Image(1))
        .rename('flood')
        .toFloat()
        .clip(roi)
        .getDownloadURL({
          name: `flood_hand${handValue}m_${scale}m`,   // a resolução usada fica no nome do arquivo
          scale: scale,
          region: roi,
          fileFormat: 'GeoTIFF'
        });
    };

    // Tenta da resolução mais fina para a mais grossa, sem avisar o usuário: ele só vê "Processando…".
    const ESCALAS = [30, 90, 500, 1000];
    let ultimoErro;
    for (const escala of ESCALAS) {
      try {
        const url = await exportFlood(escala);
        if (escala !== ESCALAS[0]) console.warn(`[export] GeoTIFF gerado em ${escala} m`);
        return res.json({ url });
      } catch (err) {
        ultimoErro = err;
        console.warn(`[export] falhou em ${escala} m: ${err.message}`);
      }
    }
    throw ultimoErro;

  } catch (err) {
    console.error('Erro geral na exportação:', err);
    res.status(500).send('Erro ao gerar o download no GEE.');
  }
});

app.post('/log-access', (req, res) => {
  const { name, email } = req.body;
  if (name && email) {
    sendAccessEmail(name, email);
    return res.status(200).send('Acesso registrado');
  }
  return res.status(400).send('Nome ou e-mail ausente.');
});





app.listen(PORT, '0.0.0.0', () => console.log(`Servidor rodando na porta ${PORT}`));
