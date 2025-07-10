// app.js


document.addEventListener('DOMContentLoaded', () => {

  // ──────────────── 1. Função auxiliar ─────────────────
  function buildTileUrl(mapId) {
    const idPath = mapId.mapid.startsWith('projects/')
      ? mapId.mapid
      : `maps/${mapId.mapid}`;
    const base = `https://earthengine.googleapis.com/v1alpha/${idPath}/tiles/{z}/{x}/{y}`;
    return mapId.token ? `${base}?token=${mapId.token}` : base;
  }

  function styleRed(feature) {
    return { color: 'red', weight: 1, fillOpacity: 0.6 };
  }

  // ──────────────── 2. Mapa base ───────────────────────
  const map = L.map('map').setView([-10, -52], 4);

  const baseOSM = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: 'Map data © OpenStreetMap contributors'
  });

  const baseBlack = L.tileLayer('https://tiles.stadiamaps.com/tiles/alidade_smooth_dark/{z}/{x}/{y}{r}.png', {
    attribution: '&copy; Stadia Maps, OpenMapTiles & OpenStreetMap contributors'
  });

  const baseEsri = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    attribution: 'Tiles © Esri'
  }).addTo(map);

  const baseLayers = {
    'OpenStreetMap': baseOSM,
    'Esri Satélite': baseEsri,
    'Mapa Escuro': baseBlack
  };

  const layerControl = L.control.layers(baseLayers, {}, { collapsed: false }).addTo(map);

  // ──────────────── 2.1 Hidrografia SNIRH ───────────────
  const hidrografiaSNIRH = L.esri.dynamicMapLayer({
    url: 'https://www.snirh.gov.br/arcgis/rest/services/AtlasAguas2020/Hidrografia_vfinal/MapServer',
    opacity: 0.8
  });
  layerControl.addOverlay(hidrografiaSNIRH, 'Hidrografia SNIRH');

  

  // ──────────────── 3. ROI desenhada ───────────────────
  const drawnItems = new L.FeatureGroup();
  map.addLayer(drawnItems);

  const drawControl = new L.Control.Draw({
    edit: { featureGroup: drawnItems },
    draw: { polygon: true, rectangle: true, circle: false, marker: false, polyline: false }
  });
  map.addControl(drawControl);

  let currentGeometry = null;

  map.on(L.Draw.Event.CREATED, event => {
    drawnItems.clearLayers();
    drawnItems.addLayer(event.layer);
    currentGeometry = event.layer.toGeoJSON().geometry;
  });

  // ──────────────── 4. Upload de geometria ─────────────
  document.getElementById('upload').addEventListener('change', async e => {
    const file = e.target.files[0];
    if (!file) return;

    const valid = ['.zip', '.kml', '.kmz', '.geojson', '.json']
      .some(ext => file.name.toLowerCase().endsWith(ext));

    if (!valid) return alert('⚠️ Formato de arquivo não suportado.');

    const formData = new FormData();
    formData.append('file', file);

    try {
      const resp = await fetch('/upload-geometry', {
        method: 'POST',
        body: formData
      });

      if (!resp.ok) throw new Error(await resp.text());
      const data = await resp.json();
      if (!data.geometry) throw new Error('Geometria não retornada');

      const simplified = turf.simplify({
        type: 'Feature',
        geometry: data.geometry,
        properties: {}
      }, {
        tolerance: 0.005,
        highQuality: false
      });

      currentGeometry = simplified.geometry;
      drawnItems.clearLayers();
      const layer = L.geoJSON({ type: 'Feature', geometry: currentGeometry }, {
        style: { color: '#000', weight: 2, fillOpacity: 0.2 }
      });

      layer.addTo(drawnItems);
      map.fitBounds(layer.getBounds());
      layerControl.addOverlay(layer, 'ROI – Upload');
      alert('✅ ROI carregada com sucesso (simplificada)');
    } catch (err) {
      console.error(err);
      alert(`❌ Erro ao processar o arquivo: ${err.message}`);
    }
  });

// ──────────────── 5. Botão Analisar HAND ─────────────
  document.getElementById('analyze').addEventListener('click', async () => {
  const handValue = document.getElementById('hand-value').value;
  if (!currentGeometry) return alert('⚠️ Desenhe ou envie uma área primeiro.');
  if (!handValue) return alert('⚠️ Defina um valor de HAND.');

  const name = localStorage.getItem('userName');
  const email = localStorage.getItem('userEmail');

  try {
    const response = await fetch('/analyze-hand', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        geometry: currentGeometry,
        handValue: parseFloat(handValue),
        name,
        email
      })
    });

    if (!response.ok) throw new Error(await response.text());
    const data = await response.json();

    document.getElementById('result').innerText =
      `🌊 Área inundada estimada: ${data.floodedArea_km2} km²`;

    const tileUrl = buildTileUrl(data.mapId);
    if (window.floodLayer) map.removeLayer(window.floodLayer);
    window.floodLayer = L.tileLayer(tileUrl, { opacity: 0.6 }).addTo(map);
    layerControl.addOverlay(window.floodLayer, `Inundação HAND (${handValue} m)`);

    const buildingsCard = document.getElementById('buildings-card');
    const buildingsText = document.getElementById('buildings-count');
    buildingsCard.style.display = 'block';
    buildingsText.innerText = '⏳ Calculando...';

    const buildingsResp = await fetch('/analyze-buildings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ geometry: currentGeometry, handValue: parseFloat(handValue) })
    });

    if (!buildingsResp.ok) {
      buildingsText.innerText = '⚠️ Erro ao calcular edifícios';
      return;
    }

    const buildingsData = await buildingsResp.json();

    if (window.buildingsLayer) map.removeLayer(window.buildingsLayer);
    if (buildingsData.features && buildingsData.features.length > 0) {
      window.buildingsLayer = L.geoJSON(buildingsData.features, {
        style: styleRed,
        pointToLayer: () => null,
        filter: f => f.geometry.type !== 'Point' && f.geometry.type !== 'MultiPoint'
      }).addTo(map);

      layerControl.addOverlay(window.buildingsLayer, 'Edifícios Atingidos');
      buildingsText.innerText = `${buildingsData.buildingsAffected.toLocaleString()} edifícios afetados`;
    } else {
      buildingsCard.style.display = 'none';
    }

  } catch (err) {
    console.error(err);
    alert(`❌ Erro na análise: ${err.message}`);
  }
});

  // ──────────────── 6. Botão de Download ───────────────
  document.getElementById('download').addEventListener('click', async () => {
    const handValue = document.getElementById('hand-value').value;
    if (!currentGeometry) return alert('⚠️ Desenhe ou envie uma área primeiro.');
    if (!handValue) return alert('⚠️ Defina um valor de HAND.');

    try {
      const resp = await fetch('/export-flood', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ geometry: currentGeometry, handValue: parseFloat(handValue) })
      });

      if (!resp.ok) throw new Error(await resp.text());
      const { url, warning } = await resp.json();

      if (url) {
        if (warning) alert(warning);
        window.open(url, '_blank');
      } else {
        alert('⚠️ URL de download não gerada.');
      }
    } catch (err) {
      console.error('❌ Erro ao gerar o download:', err);
      alert(`❌ Erro ao gerar download: ${err.message}`);
    }
  });

});

// ──────────────── 7. Modal de boas-vindas ───────────────
document.addEventListener('DOMContentLoaded', () => {
  const modalShown = localStorage.getItem('hideWelcomeModal');
  if (!modalShown) {
    const modal = new bootstrap.Modal(document.getElementById('welcomeModal'));
    modal.show();

    document.getElementById('welcomeOkBtn').addEventListener('click', () => {
      if (document.getElementById('dontShowAgain').checked) {
        localStorage.setItem('hideWelcomeModal', 'true');
      }
      modal.hide();
    });
  }
});

