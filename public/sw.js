/* avisos na barra do celular quando o jogo está fechado; não guarda nada da página */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
const TELA = ['un', 'msg', 'ped', 'exp'];
self.addEventListener('push', e => {
  let d = {}; try { d = e.data.json() || {}; } catch (x) { /* aviso sem texto */ }
  e.waitUntil(self.registration.showNotification(String(d.t || 'Refúgio Z').slice(0, 60), {
    body: String(d.b || 'Chegou uma mensagem.').slice(0, 240), icon: '/icone-192.png', badge: '/selo.png',
    tag: 'rz-' + String(d.g || 'msg').slice(0, 20), renotify: true, lang: 'pt-BR', data: { u: TELA.includes(d.u) ? d.u : 'msg' },
  }));
});
/* tocar no aviso volta para o jogo aberto ou abre o jogo na tela certa */
self.addEventListener('notificationclick', e => {
  e.notification.close(); const u = (e.notification.data || {}).u || 'msg';
  e.waitUntil((async () => {
    for (const c of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) try { await c.focus(); c.postMessage({ t: 'abre', u }); return; } catch (x) { /* essa janela não pode vir para a frente */ }
    await self.clients.openWindow('/#' + u);
  })());
});
