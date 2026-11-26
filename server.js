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

    const hand = ee.Image("users/gena/GlobalHAND/30m/hand-5000");
    const floodedMask = hand.lte(ee.Number(handValue));
    const flooded = floodedMask.updateMask(floodedMask).clip(roi);

    const floodedBinary = flooded.selfMask();
    const floodedAreaImage = floodedBinary.multiply(ee.Image.pixelArea()).divide(1e6);

    const areaStats = floodedAreaImage.reduceRegion({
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

    const areaValue = result?.b1 ?? result?.sum ?? result?.constant;
    const area_km2 = areaValue && !isNaN(areaValue)
      ? areaValue.toFixed(2)
      : '0.00';

    res.json({
      floodedArea_km2: area_km2,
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

    const hand = ee.Image("users/gena/GlobalHAND/30m/hand-5000");
    const flooded = hand.lte(ee.Number(handValue)).selfMask().clip(roi);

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

    const hand = ee.Image("users/gena/GlobalHAND/30m/hand-5000");
    const flooded = hand.lte(ee.Number(handValue)).selfMask().clip(roi);

    const exportFlood = (scale) => {
      return flooded
        .multiply(ee.Image(1))
        .rename('flood')
        .toFloat()
        .clip(roi)
        .getDownloadURL({
          name: `flood_${handValue}m`,
          scale: scale,
          region: roi,
          fileFormat: 'GeoTIFF'
        });
    };

    try {
      const url = await exportFlood(30);
      return res.json({ url });
    } catch (err) {
      console.warn('Erro com resolução 30m, tentando 1000m...', err.message);

      const url = await exportFlood(1000);
      return res.json({
        url,
        warning: 'A geometria era muito grande. A resolução foi ajustada para 1000m.'
      });
    }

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

// app.post('/jrc-water', async (req, res) => {
//   try {
//     const { geometry } = req.body;
//     if (!geometry) return res.status(400).send('Geometria ausente.');

//     // Truncar e simplificar no servidor
//     const truncate = n => parseFloat(n.toFixed(6));
//     const walk = coords =>
//       Array.isArray(coords[0]) ? coords.map(walk) : coords.slice(0, 2).map(truncate);

//     const roi = ee.Geometry({
//       type: geometry.type,
//       coordinates: walk(geometry.coordinates)
//     }).simplify(100); // simplificação maior

//     const jrc = ee.Image('JRC/GSW1_3/GlobalSurfaceWater').select('occurrence');
//     const permanentWater = jrc.gte(90).selfMask();

//     const visParams = { min: 0, max: 100, palette: ['#00FFFF', '0000ff'] };
//     const mapId = await permanentWater.visualize(visParams).getMap();

//     res.json({ mapId });

//   } catch (err) {
//     console.error('Erro ao gerar camada JRC:', err);
//     res.status(500).send('Erro ao carregar JRC');
//   }
// });




app.listen(PORT, '0.0.0.0', () => console.log(`Servidor rodando na porta ${PORT}`));
