/* =============================================================================
   app.js — mapa (mapas base como no MonitorGEO), área de estudo, análise HAND,
   edifícios atingidos e download do GeoTIFF.
   ========================================================================== */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------- Estado
  let currentGeometry = null;
  let floodLayer = null;
  let buildingsLayer = null;
  let aguaLayer = null;
  let ocupado = false;

  // ---------------------------------------------------------------- Avisos
  function aviso(texto, tipo = 'info') {
    const el = $('aviso');
    if (!texto) { el.hidden = true; return; }
    el.className = `aviso ${tipo === 'info' ? '' : tipo}`.trim();
    el.textContent = texto;
    el.hidden = false;
  }

  function carregando(btn, ativo, texto) {
    if (ativo) {
      btn.dataset.original = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = `<span class="giro" aria-hidden="true"></span>${texto}`;
    } else if (btn.dataset.original) {
      btn.innerHTML = btn.dataset.original;
      btn.disabled = false;
    }
  }

  // O servidor responde texto ou JSON { error } (limites de uso: área grande, limite diário)
  async function lerErro(resp) {
    const t = (await resp.text()).trim();
    try { const j = JSON.parse(t); if (j && j.error) return j.error; } catch { /* texto simples */ }
    return t || `Erro ${resp.status}`;
  }

  // Limites de uso (os mesmos do servidor, em limites.js)
  const LIMITE_AREA_HA = 20000;
  const fmtHa = (ha) => ha.toLocaleString('pt-BR', { maximumFractionDigits: ha < 10 ? 1 : 0 });

  // ---------------------------------------------------------------- Mapa
  const map = L.map('map', {
    center: [-14.5, -52.5],
    zoom: 4,
    zoomControl: false,
    maxZoom: 20,
  });

  L.control.scale({ imperial: false, position: 'bottomright' }).addTo(map);

  // Créditos: abertos ao carregar; ao mexer no mapa ficam num "i" que abre com um clique.
  map.attributionControl.setPrefix(false);
  const creditos = map.attributionControl.getContainer();
  creditos.classList.add('atrib-compacta');
  creditos.setAttribute('role', 'button');
  creditos.setAttribute('tabindex', '0');
  creditos.setAttribute('aria-label', 'Créditos do mapa');
  const recolherCreditos = (r) => creditos.classList.toggle('is-recolhida', r);
  map.on('dragstart zoomstart', () => recolherCreditos(true));
  L.DomEvent.disableClickPropagation(creditos);
  creditos.addEventListener('click', (e) => {
    if (!e.target.closest('a')) recolherCreditos(!creditos.classList.contains('is-recolhida'));
  });

  // Mapas base (os mesmos do MonitorGEO)
  const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';
  const ESRI_ATTR = 'Esri, Maxar, Earthstar Geographics';
  const CANVAS_ATTR = 'Esri, HERE, Garmin, © OpenStreetMap';

  const baseLayers = {
    // Até o 18 nativo: acima disso o Esri devolve "Map data not yet available" na zona rural.
    esri: L.tileLayer(`${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`,
      { maxZoom: 20, maxNativeZoom: 18, attribution: ESRI_ATTR }),
    topo: L.tileLayer(`${ESRI}/World_Topo_Map/MapServer/tile/{z}/{y}/{x}`,
      { maxZoom: 20, maxNativeZoom: 19, attribution: 'Esri e colaboradores' }),
    osm: L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
      { maxZoom: 19, attribution: '© OpenStreetMap' }),
    escuro: L.layerGroup([
      L.tileLayer(`${ESRI}/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`,
        { maxZoom: 20, maxNativeZoom: 16, attribution: CANVAS_ATTR }),
      L.tileLayer(`${ESRI}/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}`,
        { maxZoom: 17, maxNativeZoom: 16 }),
    ]),
  };

  // Só os nomes de lugares, por cima do satélite no modo "Satélite com nomes".
  const labelsLayer = L.tileLayer(`${ESRI}/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}`,
    { maxZoom: 17, maxNativeZoom: 16, pane: 'shadowPane', attribution: CANVAS_ATTR });

  const hidrografia = L.esri.dynamicMapLayer({
    url: 'https://www.snirh.gov.br/arcgis/rest/services/AtlasAguas2020/Hidrografia_vfinal/MapServer',
    opacity: 0.85,
    attribution: 'Hidrografia: ANA/SNIRH',
  });

  let currentBase = 'hybrid';
  baseLayers.esri.addTo(map);
  labelsLayer.addTo(map);

  function setBaseMap(id) {
    currentBase = id;
    Object.values(baseLayers).forEach((l) => { if (map.hasLayer(l)) map.removeLayer(l); });
    if (id === 'hybrid') {
      baseLayers.esri.addTo(map);
      if (!map.hasLayer(labelsLayer)) labelsLayer.addTo(map);
    } else {
      baseLayers[id].addTo(map);
      if (map.hasLayer(labelsLayer)) map.removeLayer(labelsLayer);
    }
    seletor.rebuild();
  }

  // Área de estudo
  const drawnItems = new L.FeatureGroup().addTo(map);
  const ESTILO_AREA = { color: '#fbbf24', weight: 2.5, fillOpacity: 0.06 };

  // ---------------------------------------------------------------- Seletor de camadas
  const SVG_CAMADAS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5M2 12l10 5 10-5"/></svg>';

  const Seletor = L.Control.extend({
    options: { position: 'topleft' },
    onAdd() {
      const root = L.DomUtil.create('div', 'lc');
      root.innerHTML = `
        <button type="button" class="lc-toggle" aria-expanded="false" aria-controls="lc-painel">
          ${SVG_CAMADAS}<span>Mapa base</span>
        </button>
        <div class="lc-painel" id="lc-painel" hidden></div>`;
      L.DomEvent.disableClickPropagation(root);
      L.DomEvent.disableScrollPropagation(root);
      const btn = root.querySelector('.lc-toggle');
      this._painel = root.querySelector('.lc-painel');
      const abrir = (sim) => {
        this._painel.hidden = !sim;
        btn.setAttribute('aria-expanded', String(sim));
      };
      btn.addEventListener('click', () => abrir(this._painel.hidden));
      document.addEventListener('click', (e) => { if (!root.contains(e.target)) abrir(false); }, true);
      this.rebuild();
      return root;
    },
    rebuild() {
      if (!this._painel) return;
      const bases = [
        ['hybrid', 'Satélite com nomes', `${ESRI}/World_Imagery/MapServer/tile/5/16/11`],
        ['esri', 'Satélite', `${ESRI}/World_Imagery/MapServer/tile/5/16/11`],
        ['topo', 'Relevo', `${ESRI}/World_Topo_Map/MapServer/tile/5/16/11`],
        ['osm', 'Ruas', 'https://tile.openstreetmap.org/5/11/16.png'],
        ['escuro', 'Escuro', `${ESRI}/Canvas/World_Dark_Gray_Base/MapServer/tile/5/16/11`],
      ];
      const camadas = [
        ['rotulos', 'Nomes de lugares', labelsLayer, null],
        ['hidro', 'Hidrografia (ANA/SNIRH)', hidrografia, null],
        ['agua', 'Água permanente (JRC)', aguaLayer, '#1d4ed8'],
        ['area', 'Área de estudo', drawnItems, '#fbbf24'],
        ['inund', 'Mancha de inundação', floodLayer, '#00bfff'],
        ['edif', 'Edifícios atingidos', buildingsLayer, '#ff3b30'],
      ].filter(([, , layer]) => layer);

      this._painel.innerHTML = `
        <span class="lc-sub">Mapa base</span>
        <div class="lc-bases">
          ${bases.map(([id, nome, img]) => `
            <label class="lc-base">
              <input type="radio" name="lc-base" value="${id}"${currentBase === id ? ' checked' : ''}/>
              <img src="${img}" alt="" loading="lazy" width="64" height="48"/>
              ${id === 'hybrid' ? '<span class="lc-base-nomes" aria-hidden="true">Aa</span>' : ''}
              <span>${nome}</span>
            </label>`).join('')}
        </div>
        <span class="lc-sub">Camadas</span>
        ${camadas.map(([k, nome, layer, cor]) => `
          <label class="lc-linha">
            <input type="checkbox" data-k="${k}"${map.hasLayer(layer) ? ' checked' : ''}/>
            <span>${nome}</span>
            ${cor ? `<span class="lc-amostra" style="background:${cor}"></span>` : ''}
          </label>`).join('')}`;

      this._painel.querySelectorAll('input[name="lc-base"]').forEach((inp) => {
        inp.addEventListener('change', () => { if (inp.checked) setBaseMap(inp.value); });
      });
      const porChave = Object.fromEntries(camadas.map(([k, , layer]) => [k, layer]));
      this._painel.querySelectorAll('input[data-k]').forEach((inp) => {
        inp.addEventListener('change', () => {
          const layer = porChave[inp.dataset.k];
          if (inp.checked) layer.addTo(map); else map.removeLayer(layer);
        });
      });
    },
  });
  // ---------------------------------------------------------------- Busca de lugares
  // Endereço, cidade, estado ou país pelo Nominatim (OpenStreetMap), ou coordenadas "lat, lon".
  // A busca só roda ao enviar (Enter ou lupa): a política do Nominatim não permite autocompletar.
  const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
  const buscaLayer = L.layerGroup().addTo(map);
  const ESTILO_BUSCA = { color: '#ffffff', weight: 2, dashArray: '6 6', fill: false, interactive: false };
  const TIPOS = {
    country: 'País', state: 'Estado', region: 'Região', state_district: 'Região',
    county: 'Município', municipality: 'Município', city: 'Cidade', town: 'Cidade', village: 'Povoado',
    hamlet: 'Localidade', suburb: 'Bairro', neighbourhood: 'Bairro', quarter: 'Bairro', city_district: 'Distrito',
    road: 'Rua', house: 'Endereço', building: 'Edifício', postcode: 'CEP', river: 'Rio', water: 'Corpo d’água',
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // "-23.55, -46.63", "-23.55 -46.63" ou "-23,55; -46,63"
  function lerCoordenadas(txt) {
    const m = txt.match(/^\s*(-?\d{1,3}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/)
      || txt.match(/^\s*(-?\d{1,3}(?:,\d+)?)\s*[;\s]\s*(-?\d{1,3}(?:,\d+)?)\s*$/);
    if (!m) return null;
    const [lat, lon] = [m[1], m[2]].map((v) => parseFloat(v.replace(',', '.')));
    return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? L.latLng(lat, lon) : null;
  }

  const SVG_LUPA = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>';
  const SVG_X = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>';

  const Busca = L.Control.extend({
    options: { position: 'topleft' },
    onAdd() {
      const root = L.DomUtil.create('div', 'busca');
      root.innerHTML = `
        <form class="busca-form" role="search">
          <input type="search" class="busca-campo" placeholder="Buscar endereço, cidade, estado ou país"
                 aria-label="Buscar lugar no mapa" autocomplete="off" enterkeyhint="search" />
          <button type="button" class="busca-limpar" aria-label="Limpar busca" hidden>${SVG_X}</button>
          <button type="submit" class="busca-ir" aria-label="Buscar">${SVG_LUPA}</button>
        </form>
        <div class="busca-lista" role="listbox" aria-label="Resultados da busca" hidden></div>`;
      L.DomEvent.disableClickPropagation(root);
      L.DomEvent.disableScrollPropagation(root);

      const form = root.querySelector('form');
      const campo = root.querySelector('.busca-campo');
      const limpar = root.querySelector('.busca-limpar');
      const ir = root.querySelector('.busca-ir');
      const lista = root.querySelector('.busca-lista');
      let resultados = [];
      let pedido = null;

      const mostrarLista = (sim) => { lista.hidden = !sim; };
      const mensagem = (txt) => { lista.innerHTML = `<p class="busca-msg">${esc(txt)}</p>`; mostrarLista(true); };

      function irPara(i) {
        const r = resultados[i];
        if (!r) return;
        buscaLayer.clearLayers();
        const gj = r.geojson;
        if (gj && /Polygon/.test(gj.type)) {
          L.geoJSON(gj, { style: ESTILO_BUSCA, attribution: 'Busca: © OpenStreetMap' }).addTo(buscaLayer);
        } else {
          L.circleMarker([+r.lat, +r.lon], {
            radius: 8, color: '#ffffff', weight: 2.5, fillColor: '#122b40', fillOpacity: 1, interactive: false,
            attribution: 'Busca: © OpenStreetMap',
          }).addTo(buscaLayer);
        }
        const [s, n, w, e] = (r.boundingbox || []).map(Number);
        if ([s, n, w, e].every(Number.isFinite) && (n - s > 1e-4 || e - w > 1e-4)) {
          map.fitBounds([[s, w], [n, e]], { padding: [30, 30], maxZoom: 17 });
        } else {
          map.setView([+r.lat, +r.lon], 17);
        }
        lista.querySelectorAll('.busca-item').forEach((b, j) => b.setAttribute('aria-selected', String(j === i)));
      }

      async function buscar() {
        const q = campo.value.trim();
        if (!q) return;
        const ll = lerCoordenadas(q);
        if (ll) {
          resultados = [{ lat: ll.lat, lon: ll.lng, name: q, display_name: 'Coordenadas' }];
          mostrarLista(false);
          irPara(0);
          return;
        }
        pedido?.abort();
        pedido = new AbortController();
        ir.disabled = true;
        mensagem('Buscando…');
        try {
          const url = `${NOMINATIM}?format=jsonv2&limit=6&polygon_geojson=1&polygon_threshold=0.005`
            + `&accept-language=pt-BR&q=${encodeURIComponent(q)}`;
          const resp = await fetch(url, { signal: pedido.signal });
          if (!resp.ok) throw new Error(resp.status);
          resultados = await resp.json();
        } catch (err) {
          if (err.name === 'AbortError') return;
          resultados = [];
          mensagem('Não foi possível buscar agora. Tente de novo em instantes.');
          return;
        } finally {
          ir.disabled = false;
        }
        if (!resultados.length) { mensagem('Nenhum lugar encontrado. Tente outro nome ou inclua a cidade e o estado.'); return; }

        lista.innerHTML = resultados.map((r, i) => {
          const nome = r.name || r.display_name.split(',')[0];
          const resto = r.display_name.startsWith(nome) ? r.display_name.slice(nome.length).replace(/^,\s*/, '') : r.display_name;
          const tipo = TIPOS[r.addresstype] || '';
          return `<button type="button" class="busca-item" role="option" data-i="${i}" aria-selected="false">
              <span class="busca-nome">${esc(nome)}${tipo ? ` <em>${esc(tipo)}</em>` : ''}</span>
              ${resto ? `<span class="busca-local">${esc(resto)}</span>` : ''}
            </button>`;
        }).join('');
        mostrarLista(true);
        irPara(0);
        if (resultados.length === 1) mostrarLista(false);
      }

      form.addEventListener('submit', (e) => { e.preventDefault(); buscar(); });
      campo.addEventListener('input', () => { limpar.hidden = !campo.value; });
      campo.addEventListener('focus', () => { if (lista.children.length && resultados.length > 1) mostrarLista(true); });
      campo.addEventListener('keydown', (e) => { if (e.key === 'Escape') { mostrarLista(false); campo.blur(); } });
      lista.addEventListener('click', (e) => {
        const item = e.target.closest('.busca-item');
        if (!item) return;
        irPara(+item.dataset.i);
        mostrarLista(false);
      });
      limpar.addEventListener('click', () => {
        pedido?.abort();
        campo.value = '';
        limpar.hidden = true;
        resultados = [];
        lista.innerHTML = '';
        mostrarLista(false);
        buscaLayer.clearLayers();
        ir.disabled = false;
        campo.focus();
      });
      document.addEventListener('click', (e) => { if (!root.contains(e.target)) mostrarLista(false); }, true);
      return root;
    },
  });
  new Busca().addTo(map);

  const seletor = new Seletor().addTo(map);
  L.control.zoom({ position: 'topright' }).addTo(map);

  // Resumo do resultado sobre o mapa (só aparece no celular, onde o painel fica abaixo do mapa)
  const Resumo = L.Control.extend({
    options: { position: 'bottomleft' },
    onAdd() {
      const el = L.DomUtil.create('div', 'resumo-mapa');
      el.hidden = true;
      el.setAttribute('aria-hidden', 'true');
      L.DomEvent.disableClickPropagation(el);
      return el;
    },
  });
  const resumo = new Resumo().addTo(map);
  function mostrarResumo(area, edificios) {
    const el = resumo.getContainer();
    if (area == null) { el.hidden = true; return; }
    el.innerHTML = `<span><i class="agua"></i><b>${area}</b> km²</span>`
      + `<span><i class="edif"></i><b>${edificios ?? '…'}</b> edifícios</span>`;
    el.hidden = false;
  }

  // ---------------------------------------------------------------- Área de estudo
  function areaHa(geom) {
    try { return turf.area({ type: 'Feature', geometry: geom, properties: {} }) / 1e4; } catch { return null; }
  }

  function formatarArea(ha) {
    if (ha == null) return '';
    const km2 = ha / 100;
    const txtKm2 = km2 >= 100 ? Math.round(km2).toLocaleString('pt-BR')
      : km2.toLocaleString('pt-BR', { maximumFractionDigits: 2 });
    return `${txtKm2} km² (${fmtHa(ha)} ha)`;
  }

  // Devolve false (e descarta a área) se passar do limite de 20.000 ha.
  function definirArea(geom, layer) {
    const ha = areaHa(geom);
    if (ha != null && ha > LIMITE_AREA_HA) {
      aviso(`A área tem ${fmtHa(ha)} ha e o limite é ${fmtHa(LIMITE_AREA_HA)} ha por análise. `
        + 'Desenhe ou envie uma área menor.', 'erro');
      return false;
    }
    limparResultado();
    drawnItems.clearLayers();
    layer.setStyle?.(ESTILO_AREA);
    drawnItems.addLayer(layer);
    currentGeometry = geom;
    map.fitBounds(drawnItems.getBounds(), { padding: [40, 40], maxZoom: 15 });
    const info = $('area-info');
    info.textContent = `Área definida · ${formatarArea(ha)}`;
    info.hidden = false;
    $('passo-area').classList.add('feito');
    carregarAgua();
    seletor.rebuild();
    return true;
  }

  // Água permanente (JRC Global Surface Water): camada global, pedida uma vez ao servidor e ligada
  // na primeira área definida. Depois fica no seletor de camadas para ligar e desligar.
  let pedidoAgua = null;
  function carregarAgua() {
    if (aguaLayer || pedidoAgua) return;
    pedidoAgua = fetch('/camada-agua')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))))
      .then(({ mapId }) => {
        aguaLayer = L.tileLayer(buildTileUrl(mapId), {
          opacity: 0.8, maxZoom: 20, zIndex: 5, attribution: 'Água permanente: EC JRC/Google',
        }).addTo(map);
        seletor.rebuild();
      })
      .catch((err) => console.warn('Camada de água permanente indisponível:', err))
      .finally(() => { pedidoAgua = null; });
  }

  // ---------------------------------------------------------------- Ferramentas de desenho
  // Próprias, com eventos de ponteiro: funcionam igual com mouse e com o dedo. (O leaflet-draw não
  // respondia ao arrasto por toque no Leaflet 1.9 e, no celular, engolia o primeiro toque depois do polígono.)
  const cont = map.getContainer();
  const COR = '#fbbf24';

  // Barra sobre o mapa enquanto desenha: dica + Desfazer / Concluir / Cancelar
  const barra = L.DomUtil.create('div', 'barra-desenho', cont);
  barra.hidden = true;
  barra.innerHTML = `
    <span class="barra-dica"></span>
    <div class="barra-botoes">
      <button type="button" data-acao="desfazer">Desfazer</button>
      <button type="button" data-acao="concluir" class="primario">Concluir</button>
      <button type="button" data-acao="cancelar">Cancelar</button>
    </div>`;
  L.DomEvent.disableClickPropagation(barra);
  L.DomEvent.disableScrollPropagation(barra);
  ['pointerdown', 'pointerup'].forEach((t) => barra.addEventListener(t, (e) => e.stopPropagation()));
  function mostrarBarra(dica, { desfazer = false, concluir = false } = {}) {
    if (dica == null) { barra.hidden = true; return; }
    barra.querySelector('.barra-dica').textContent = dica;
    barra.querySelector('[data-acao="desfazer"]').hidden = !desfazer;
    barra.querySelector('[data-acao="concluir"]').hidden = !concluir;
    barra.hidden = false;
  }

  function concluirDesenho(camada) {
    pararDesenho();
    aviso('');
    definirArea(camada.toGeoJSON().geometry, camada);
  }

  // Polígono: toque/clique marca vértice; arrastar move o mapa; fecha no primeiro ponto ou em Concluir.
  const poligono = (() => {
    let ativo = false;
    let pts = [];
    let inicio = null;
    let linha = null;
    let guia = null;
    const marcas = L.layerGroup();

    function atualizar(cursor) {
      linha.setLatLngs(pts);
      guia.setLatLngs(cursor && pts.length ? [pts[pts.length - 1], cursor] : []);
      const n = pts.length;
      mostrarBarra(
        n === 0 ? 'Toque ou clique no mapa para marcar o primeiro vértice.'
          : n < 3 ? 'Marque o próximo vértice.'
            : 'Feche no primeiro ponto ou toque em Concluir.',
        { desfazer: n > 0, concluir: n >= 3 },
      );
    }
    function down(e) {
      if (!e.isPrimary || e.target.closest('.leaflet-control, .barra-desenho')) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      inicio = { x: e.clientX, y: e.clientY };
    }
    function up(e) {
      if (!inicio || !e.isPrimary) return;
      const arrastou = Math.hypot(e.clientX - inicio.x, e.clientY - inicio.y) > 8;
      inicio = null;
      if (arrastou) return;   // foi um arrasto do mapa, não um vértice
      const p = map.mouseEventToContainerPoint(e);
      if (pts.length >= 3 && map.latLngToContainerPoint(pts[0]).distanceTo(p) < (e.pointerType === 'mouse' ? 12 : 24)) {
        concluir();
        return;
      }
      const ll = map.containerPointToLatLng(p);
      pts.push(ll);
      L.circleMarker(ll, {
        radius: pts.length === 1 ? 7 : 5, color: '#fff', weight: 2, fillColor: COR, fillOpacity: 1, interactive: false,
      }).addTo(marcas);
      atualizar();
    }
    function move(e) {
      if (e.pointerType === 'mouse' && pts.length) atualizar(map.mouseEventToLatLng(e));
    }
    function concluir() {
      if (pts.length < 3) return;
      const camada = L.polygon(pts.slice(), ESTILO_AREA);
      if (turf.kinks(camada.toGeoJSON()).features.length) {
        mostrarBarra('As bordas se cruzam. Desfaça o último ponto e tente de novo.', { desfazer: true, concluir: false });
        return;
      }
      concluirDesenho(camada);
    }
    function desfazer() {
      if (!pts.length) return;
      pts.pop();
      const ms = marcas.getLayers();
      marcas.removeLayer(ms[ms.length - 1]);
      atualizar();
    }
    function enable() {
      if (ativo) return;
      ativo = true;
      pts = [];
      linha = L.polyline([], { color: COR, weight: 2.5, interactive: false }).addTo(map);
      guia = L.polyline([], { color: COR, weight: 1.5, dashArray: '4 6', interactive: false }).addTo(map);
      marcas.addTo(map);
      map.doubleClickZoom.disable();
      cont.style.cursor = 'crosshair';
      cont.addEventListener('pointerdown', down, true);
      cont.addEventListener('pointerup', up, true);
      cont.addEventListener('pointermove', move, true);
      atualizar();
    }
    function disable() {
      if (!ativo) return;
      ativo = false;
      map.removeLayer(linha);
      map.removeLayer(guia);
      marcas.clearLayers();
      map.removeLayer(marcas);
      map.doubleClickZoom.enable();
      cont.style.cursor = '';
      cont.removeEventListener('pointerdown', down, true);
      cont.removeEventListener('pointerup', up, true);
      cont.removeEventListener('pointermove', move, true);
    }
    return { enable, disable, concluir, desfazer };
  })();

  // Retângulo: arrastar desenha (o mapa fica parado enquanto a ferramenta está ligada).
  const retangulo = (() => {
    let ativo = false;
    let inicio = null;
    let temp = null;
    let ponteiro = null;
    const ponto = (e) => map.mouseEventToLatLng(e);

    function down(e) {
      if (!e.isPrimary || e.target.closest('.leaflet-control, .barra-desenho')) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      ponteiro = e.pointerId;
      cont.setPointerCapture?.(e.pointerId);
      inicio = ponto(e);
      temp = L.rectangle(L.latLngBounds(inicio, inicio), { ...ESTILO_AREA, interactive: false }).addTo(map);
    }
    function move(e) {
      if (!temp || e.pointerId !== ponteiro) return;
      e.preventDefault();
      temp.setBounds(L.latLngBounds(inicio, ponto(e)));
    }
    function up(e) {
      if (!temp || e.pointerId !== ponteiro) return;
      const b = L.latLngBounds(inicio, ponto(e));
      map.removeLayer(temp);
      temp = null;
      const a = map.latLngToContainerPoint(b.getNorthWest());
      const z = map.latLngToContainerPoint(b.getSouthEast());
      if (Math.abs(z.x - a.x) < 10 || Math.abs(z.y - a.y) < 10) return;   // toque curto: segue esperando
      concluirDesenho(L.rectangle(b, ESTILO_AREA));
    }
    function enable() {
      if (ativo) return;
      ativo = true;
      map.dragging.disable();
      cont.style.cursor = 'crosshair';
      cont.style.touchAction = 'none';
      cont.addEventListener('pointerdown', down, true);
      cont.addEventListener('pointermove', move, true);
      cont.addEventListener('pointerup', up, true);
      cont.addEventListener('pointercancel', up, true);
      mostrarBarra('Arraste no mapa, com o mouse ou o dedo, para desenhar o retângulo.');
    }
    function disable() {
      if (!ativo) return;
      ativo = false;
      if (temp) { map.removeLayer(temp); temp = null; }
      map.dragging.enable();
      cont.style.cursor = '';
      cont.style.touchAction = '';
      cont.removeEventListener('pointerdown', down, true);
      cont.removeEventListener('pointermove', move, true);
      cont.removeEventListener('pointerup', up, true);
      cont.removeEventListener('pointercancel', up, true);
    }
    return { enable, disable };
  })();

  const desenho = { poligono, retangulo };

  function pararDesenho() {
    Object.values(desenho).forEach((d) => d.disable());
    mostrarBarra(null);
    $('btn-poligono').classList.remove('ativo');
    $('btn-retangulo').classList.remove('ativo');
    resumo.getContainer().classList.remove('oculto-desenho');
  }

  barra.addEventListener('click', (e) => {
    const acao = e.target.closest('button')?.dataset.acao;
    if (acao === 'desfazer') poligono.desfazer();
    else if (acao === 'concluir') poligono.concluir();
    else if (acao === 'cancelar') pararDesenho();
  });
  document.addEventListener('keydown', (e) => {
    if (barra.hidden || e.target.matches('input, textarea')) return;
    if (e.key === 'Escape') pararDesenho();
    else if (e.key === 'Enter') poligono.concluir();
    else if (e.key === 'Backspace') { e.preventDefault(); poligono.desfazer(); }
  });

  // No celular o mapa fica em cima: sobe até ele quando for desenhar ou ver o resultado.
  const celular = window.matchMedia('(max-width: 768px)');
  const irParaMapa = () => { if (celular.matches) window.scrollTo({ top: 0, behavior: 'smooth' }); };

  function alternarDesenho(tipo) {
    const btn = $(tipo === 'poligono' ? 'btn-poligono' : 'btn-retangulo');
    const ligado = btn.classList.contains('ativo');
    pararDesenho();
    if (ligado) return;
    aviso('');
    btn.classList.add('ativo');
    resumo.getContainer().classList.add('oculto-desenho');
    desenho[tipo].enable();
    irParaMapa();
  }
  $('btn-poligono').addEventListener('click', () => alternarDesenho('poligono'));
  $('btn-retangulo').addEventListener('click', () => alternarDesenho('retangulo'));

  // Envio de arquivo (clique ou arrastar)
  async function enviarArquivo(file) {
    if (!file) return;
    const ok = ['.zip', '.kml', '.kmz', '.geojson', '.json'].some((ext) => file.name.toLowerCase().endsWith(ext));
    if (!ok) { aviso('Formato não suportado. Use shapefile (.zip), KML, KMZ ou GeoJSON.', 'erro'); return; }

    aviso(`Lendo ${file.name}…`);
    const form = new FormData();
    form.append('file', file);
    try {
      const resp = await fetch('/upload-geometry', { method: 'POST', body: form });
      if (!resp.ok) throw new Error(await lerErro(resp));
      const data = await resp.json();
      if (!data.geometry) throw new Error('O arquivo não tem uma geometria válida.');

      const simplificada = turf.simplify(
        { type: 'Feature', geometry: data.geometry, properties: {} },
        { tolerance: 0.005, highQuality: false },
      ).geometry;
      if (definirArea(simplificada, L.geoJSON(simplificada, { style: ESTILO_AREA }))) {
        aviso(`Área carregada de ${file.name} (contorno simplificado).`, 'ok');
      }
    } catch (err) {
      console.error(err);
      aviso(`Não foi possível ler o arquivo: ${err.message}`, 'erro');
    } finally {
      $('upload').value = '';
    }
  }

  $('upload').addEventListener('change', (e) => enviarArquivo(e.target.files[0]));
  const zona = $('upload-area');
  ['dragenter', 'dragover'].forEach((ev) => zona.addEventListener(ev, (e) => {
    e.preventDefault(); zona.classList.add('arrastando');
  }));
  ['dragleave', 'drop'].forEach((ev) => zona.addEventListener(ev, () => zona.classList.remove('arrastando')));
  zona.addEventListener('drop', (e) => { e.preventDefault(); enviarArquivo(e.dataTransfer.files[0]); });

  // ---------------------------------------------------------------- Valor de HAND
  const range = $('hand-range');
  const numero = $('hand-value');
  range.addEventListener('input', () => { numero.value = range.value; });
  numero.addEventListener('input', () => { range.value = Math.min(Number(numero.value) || 0, 30); });

  function valorHand() {
    const v = parseFloat(numero.value);
    return Number.isFinite(v) && v >= 0 ? v : null;
  }

  // ---------------------------------------------------------------- Análise
  function buildTileUrl(mapId) {
    if (mapId.urlFormat) return mapId.urlFormat;
    const idPath = mapId.mapid.startsWith('projects/') ? mapId.mapid : `maps/${mapId.mapid}`;
    const base = `https://earthengine.googleapis.com/v1alpha/${idPath}/tiles/{z}/{x}/{y}`;
    return mapId.token ? `${base}?token=${mapId.token}` : base;
  }

  function limparResultado() {
    if (floodLayer) { map.removeLayer(floodLayer); floodLayer = null; }
    if (buildingsLayer) { map.removeLayer(buildingsLayer); buildingsLayer = null; }
    $('resultado').hidden = true;
    $('acoes').hidden = true;
    mostrarResumo(null);
    seletor.rebuild();
  }

  $('analyze').addEventListener('click', async () => {
    if (ocupado) return;
    const hand = valorHand();
    if (!currentGeometry) { aviso('Desenhe ou envie a área de estudo primeiro.', 'atencao'); return; }
    if (hand === null) { aviso('Informe a altura acima da drenagem, em metros.', 'atencao'); return; }

    ocupado = true;
    const btn = $('analyze');
    carregando(btn, true, 'Calculando no Earth Engine…');
    aviso('');
    limparResultado();

    let name = null, email = null;
    try { name = localStorage.getItem('userName'); email = localStorage.getItem('userEmail'); } catch { /* sem armazenamento */ }

    try {
      const resp = await fetch('/analyze-hand', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ geometry: currentGeometry, handValue: hand, name, email }),
      });
      if (!resp.ok) throw new Error(await lerErro(resp));
      const data = await resp.json();

      // zIndex acima do mapa base, que é recolocado ao trocar de base
      floodLayer = L.tileLayer(buildTileUrl(data.mapId), { opacity: 0.65, maxZoom: 20, maxNativeZoom: 18, zIndex: 6 }).addTo(map);
      const fmtKm2 = (v) => Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const km2 = fmtKm2(data.floodedArea_km2);
      $('result').innerHTML = `${km2}<small>km²</small>`;
      $('water-area').innerHTML = `${fmtKm2(data.waterArea_km2)}<small>km²</small>`;
      mostrarResumo(km2, null);
      map.fitBounds(drawnItems.getBounds(), { padding: [30, 30], maxZoom: 15 });
      irParaMapa();
      $('resultado-cab').textContent = `Resultado para HAND ≤ ${hand.toLocaleString('pt-BR')} m`;
      $('resultado').hidden = false;
      $('acoes').hidden = false;
      $('passo-hand').classList.add('feito');
      seletor.rebuild();
    } catch (err) {
      console.error(err);
      aviso(`A análise falhou: ${err.message}`, 'erro');
      carregando(btn, false);
      ocupado = false;
      return;
    }
    carregando(btn, false);

    // Edifícios atingidos (Google Open Buildings): leva mais tempo, roda depois.
    const cont = $('buildings-count');
    cont.className = 'metrica-valor carregando';
    cont.textContent = 'calculando…';
    try {
      const resp = await fetch('/analyze-buildings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ geometry: currentGeometry, handValue: hand }),
      });
      if (!resp.ok) throw new Error(await lerErro(resp));
      const data = await resp.json();
      const feicoes = (data.features || []).filter((f) => f.geometry && !/Point/.test(f.geometry.type));

      cont.className = 'metrica-valor';
      cont.textContent = Number(data.buildingsAffected || 0).toLocaleString('pt-BR');
      mostrarResumo($('result').firstChild.textContent, cont.textContent);
      if (feicoes.length) {
        buildingsLayer = L.geoJSON(feicoes, {
          style: { color: '#ff3b30', weight: 1.5, fillColor: '#ff3b30', fillOpacity: 0.35 },
        }).addTo(map);
        if (data.buildingsAffected > feicoes.length) {
          aviso(`O mapa mostra ${feicoes.length.toLocaleString('pt-BR')} dos ${Number(data.buildingsAffected).toLocaleString('pt-BR')} edifícios atingidos.`);
        }
      }
      seletor.rebuild();
    } catch (err) {
      console.error(err);
      cont.className = 'metrica-valor carregando';
      cont.textContent = 'indisponível';
      mostrarResumo($('result').firstChild.textContent, '–');
    } finally {
      ocupado = false;
    }
  });

  // ---------------------------------------------------------------- Download
  $('download').addEventListener('click', async () => {
    const hand = valorHand();
    if (!currentGeometry || hand === null) return;
    const btn = $('download');
    carregando(btn, true, 'Processando…');
    try {
      const resp = await fetch('/export-flood', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ geometry: currentGeometry, handValue: hand }),
      });
      if (!resp.ok) throw new Error(await lerErro(resp));
      const { url } = await resp.json();
      if (!url) throw new Error('O Earth Engine não devolveu o link de download.');
      aviso('Download iniciado.', 'ok');
      window.open(url, '_blank', 'noopener');
    } catch (err) {
      console.error(err);
      aviso(`Não foi possível gerar o download: ${err.message}`, 'erro');
    } finally {
      carregando(btn, false);
    }
  });

  // ---------------------------------------------------------------- Nova análise
  $('reset').addEventListener('click', () => {
    pararDesenho();
    limparResultado();
    drawnItems.clearLayers();
    currentGeometry = null;
    $('area-info').hidden = true;
    document.querySelectorAll('.passo.feito').forEach((p) => p.classList.remove('feito'));
    aviso('');
    seletor.rebuild();
  });

  // ---------------------------------------------------------------- Tutorial
  // Capturas reais do app: análise da região da Arena do Grêmio (Humaitá, Porto Alegre), HAND ≤ 5 m.
  const PASSOS = [
    {
      titulo: 'Onde a água pode chegar',
      texto: 'O modelo HAND mede a altura de cada ponto do terreno acima do curso d\'água mais próximo. Quanto menor essa altura, maior a chance de a água chegar ali numa cheia. Veja em 5 passos como usar a plataforma, com o exemplo da região da Arena do Grêmio, no Humaitá, em Porto Alegre. Antes de começar, confira os limites de uso:',
    },
    {
      titulo: 'Defina a área de estudo',
      texto: 'No Retângulo, arraste no mapa com o mouse ou o dedo. No Polígono, toque ou clique em cada vértice e feche no primeiro ponto ou em Concluir. Se já tiver o limite pronto, envie um shapefile (.zip), KML, KMZ ou GeoJSON.',
    },
    {
      titulo: 'Escolha a altura acima da drenagem',
      texto: 'Arraste a barra ou digite o valor em metros. Toda área até essa altura acima do rio mais próximo entra como inundável. Valores de 1 a 5 m marcam as várzeas; valores maiores simulam cheias mais extremas.',
    },
    {
      titulo: 'Calcule a área inundável',
      texto: 'Clique em Calcular área inundável. O Earth Engine processa a área e o mapa mostra a mancha em azul-claro. Rios, lagos e represas permanentes (JRC) aparecem em azul-escuro e ficam fora da conta: o painel traz a área inundável em km² e, à parte, a área de água permanente.',
    },
    {
      titulo: 'Veja os edifícios atingidos',
      texto: 'Em seguida, a plataforma cruza a mancha com o Google Open Buildings e conta os edifícios atingidos. Eles aparecem em vermelho no mapa; aproxime para ver cada um.',
    },
    {
      titulo: 'Troque o mapa base e baixe o resultado',
      texto: 'Em Mapa base, escolha satélite, relevo, ruas ou escuro e ligue ou desligue as camadas, como a hidrografia da ANA e a água permanente do JRC. Use Baixar GeoTIFF para levar a mancha para o QGIS ou ArcGIS, e Nova análise para recomeçar.',
    },
  ];

  const dialogo = $('welcomeModal');
  let passo = 0;
  $('tut-pontos').innerHTML = PASSOS.map(() => '<span></span>').join('');

  function mostrarPasso(i) {
    passo = Math.max(0, Math.min(i, PASSOS.length - 1));
    const p = PASSOS[passo];
    $('tut-img').src = `tutorial/passo-${passo}.webp`;
    $('tut-img').alt = passo === 0 ? 'Resultado de exemplo: mancha de inundação na região da Arena do Grêmio'
      : `Captura do passo ${passo}: ${p.titulo}`;
    $('tut-contador').textContent = passo === 0 ? 'Como usar' : `Passo ${passo} de ${PASSOS.length - 1}`;
    $('tut-titulo').textContent = p.titulo;
    $('tut-texto').textContent = p.texto;
    $('tut-limites').hidden = passo !== 0;
    $('tut-voltar').style.visibility = passo === 0 ? 'hidden' : 'visible';
    $('tut-avancar').textContent = passo === 0 ? 'Ver o passo a passo'
      : passo === PASSOS.length - 1 ? 'Começar' : 'Próximo';
    $('tut-pontos').querySelectorAll('span').forEach((s, k) => s.classList.toggle('ativo', k === passo));
  }

  // Pré-carrega as capturas para a troca de passo não piscar.
  PASSOS.forEach((_, k) => { const im = new Image(); im.src = `tutorial/passo-${k}.webp`; });

  $('tut-voltar').addEventListener('click', () => mostrarPasso(passo - 1));
  $('tut-avancar').addEventListener('click', () => {
    if (passo === PASSOS.length - 1) dialogo.close(); else mostrarPasso(passo + 1);
  });
  $('tut-fechar').addEventListener('click', () => dialogo.close());
  dialogo.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') mostrarPasso(passo + 1);
    if (e.key === 'ArrowLeft') mostrarPasso(passo - 1);
  });

  const abrirDialogo = () => {
    mostrarPasso(0);
    if (typeof dialogo.showModal === 'function') dialogo.showModal();
  };
  $('btn-sobre').addEventListener('click', abrirDialogo);
  dialogo.addEventListener('close', () => {
    if ($('dontShowAgain').checked) {
      try { localStorage.setItem('hideWelcomeModal', 'true'); } catch { /* sem armazenamento */ }
    }
  });
  let esconder = false;
  try { esconder = !!localStorage.getItem('hideWelcomeModal'); } catch { /* sem armazenamento */ }
  if (!esconder) abrirDialogo();
})();
