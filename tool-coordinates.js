(function () {
  'use strict';
  window.parseToolCoordinates = function (input) {
    let text = String(input || '').trim().toUpperCase();
    const url = text.match(/@([+-]?\d+(?:\.\d+)?),([+-]?\d+(?:\.\d+)?)/) ||
      text.match(/[?&](?:Q|QUERY)=([+-]?\d+(?:\.\d+)?)(?:,|%2C)([+-]?\d+(?:\.\d+)?)/);
    if (url) text = url[1] + ';' + url[2];
    if (text.startsWith('(') && text.endsWith(')')) text = text.slice(1, -1).trim();
    if (text.includes(';') || /[NSEWO]/.test(text)) text = text.replace(/(\d),(\d)/g, '$1.$2');
    function axis(value, latitude) {
      let s = value.trim(), cardinal = '';
      const start = s.match(/^[NSEWO]/), end = s.match(/[NSEWO]$/);
      if (start && end) return null;
      if (start) { cardinal = start[0]; s = s.slice(1).trim(); }
      if (end) { cardinal = end[0]; s = s.slice(0, -1).trim(); }
      if (cardinal && !(latitude ? 'NS' : 'EWO').includes(cardinal)) return null;
      if (cardinal && /^[+-]/.test(s)) return null;
      if (!/^[+-]?\d+(?:\.\d+)?(?:(?:\s*[°º]\s*|\s+)\d+(?:\.\d+)?(?:(?:\s*[′']\s*|\s+)\d+(?:\.\d+)?\s*[″"]?)?\s*[′']?)?\s*[°º]?\s*$/.test(s)) return null;
      const nums = s.match(/[+-]?\d+(?:\.\d+)?/g) || [];
      if (!nums.length || nums.length > 3) return null;
      const n = nums.map(Number);
      if (n.length > 1 && (!Number.isInteger(n[0]) || n[1] >= 60 || n[1] < 0)) return null;
      if (n.length > 2 && (!Number.isInteger(n[1]) || n[2] >= 60 || n[2] < 0)) return null;
      let result = Math.abs(n[0]) + (n[1] || 0) / 60 + (n[2] || 0) / 3600;
      if (n[0] < 0 || /^-/.test(s) || cardinal === 'S' || cardinal === 'W' || cardinal === 'O') result = -result;
      return Math.abs(result) <= (latitude ? 90 : 180) ? result : null;
    }
    const candidates = [];
    for (let i = 1; i < text.length; i++) {
      if (!/[,;\s]/.test(text[i])) continue;
      const lat = axis(text.slice(0, i), true);
      const lon = axis(text.slice(i + 1), false);
      if (lat !== null && lon !== null && !candidates.some(p => p.latitude === lat && p.longitude === lon)) {
        candidates.push({ latitude: lat, longitude: lon });
      }
    }
    if (candidates.length !== 1) throw new Error('Coordenadas inválidas ou ambíguas. Informe latitude e longitude.');
    return candidates[0];
  };
})();
