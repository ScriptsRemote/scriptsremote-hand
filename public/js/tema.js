/* =============================================================================
   tema.js — tema claro (padrão: branco e cinzas) ou escuro (azul-marinho AmbGEO), como no MonitorGEO
   e na Plataforma de Monitoramento.

   Carregado no <head>, antes do CSS desenhar: a página já nasce no tema escolhido, sem piscar. A escolha fica neste
   navegador (localStorage); sem ela vale o claro. Quem alterna é qualquer botão com [data-alternar-tema].
   ========================================================================== */
(function () {
  const CHAVE = 'ambgeo-hand:tema';

  function escolhido() {
    try {
      return localStorage.getItem(CHAVE) === 'escuro' ? 'escuro' : 'claro';
    } catch (e) {
      return 'claro';
    }
  }

  function aplicar(tema) {
    document.documentElement.dataset.tema = tema;
    const cor = document.querySelector('meta[name="theme-color"]');
    if (cor) cor.content = tema === 'escuro' ? '#0b1622' : '#ffffff';
    document.querySelectorAll('[data-alternar-tema]').forEach((b) => {
      b.setAttribute('aria-pressed', String(tema === 'escuro'));
      b.title = tema === 'escuro' ? 'Usar o tema claro' : 'Usar o tema escuro';
      b.setAttribute('aria-label', b.title);
    });
  }

  aplicar(escolhido());

  document.addEventListener('DOMContentLoaded', () => {
    aplicar(escolhido());
    document.addEventListener('click', (e) => {
      if (!e.target.closest('[data-alternar-tema]')) return;
      const novo = document.documentElement.dataset.tema === 'escuro' ? 'claro' : 'escuro';
      try { localStorage.setItem(CHAVE, novo); } catch (err) { /* sem armazenamento: vale só nesta visita */ }
      aplicar(novo);
      window.dispatchEvent(new CustomEvent('ambgeo:tema', { detail: { tema: novo } }));
    });
  });
}());
