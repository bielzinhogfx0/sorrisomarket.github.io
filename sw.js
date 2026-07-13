/**
 * Service Worker — Sorriso Supermercado
 * ------------------------------------------------------------------
 * Estratégias de cache por tipo de recurso:
 *   - Navegação (HTML)      -> Network-first, com fallback pra cache e depois offline.html
 *   - Imagens                -> Cache-first, com atualização em segundo plano
 *   - Outros recursos do app -> Stale-While-Revalidate (manifest, ícones)
 *   - Recursos de terceiros  -> Network-only (não cacheamos Maps/Fonts — dados
 *                                sensíveis a atualização e fora do nosso controle)
 *
 * Versionamento: mude CACHE_VERSION a cada deploy para invalidar caches antigos.
 * O evento "activate" limpa automaticamente qualquer cache de versões anteriores.
 * ------------------------------------------------------------------
 */

const CACHE_VERSION = 'v2';
const SHELL_CACHE = `sorriso-shell-${CACHE_VERSION}`;
const IMAGE_CACHE = `sorriso-images-${CACHE_VERSION}`;
const RUNTIME_CACHE = `sorriso-runtime-${CACHE_VERSION}`;
const ALL_CACHES = [SHELL_CACHE, IMAGE_CACHE, RUNTIME_CACHE];

// App shell: o mínimo necessário para o app abrir offline.
const APP_SHELL = [
  './index.html',
  './manifest.json',
  './offline.html',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

const MAX_IMAGE_ENTRIES = 60; // evita que o cache de imagens cresça sem limite

// ============================================================
// INSTALL — pré-cacheia o app shell
// ============================================================
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(SHELL_CACHE);
        await cache.addAll(APP_SHELL);
      } catch (err) {
        console.error('[SW] Falha ao pré-cachear o app shell:', err);
      }
      // Não força skipWaiting automático — deixamos o app pedir explicitamente
      // via postMessage, assim o usuário pode ser avisado de que há uma
      // atualização em vez de trocar a versão embaixo dele sem aviso.
    })()
  );
});

// ============================================================
// ACTIVATE — limpa caches de versões antigas
// ============================================================
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => !ALL_CACHES.includes(key))
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

// ============================================================
// MESSAGE — permite que a página force a ativação da nova versão
// (usado pelo fluxo de "Atualização disponível" no app)
// ============================================================
self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

// ============================================================
// FETCH — roteia cada requisição pra estratégia certa
// ============================================================
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return; // nunca cacheia POST/PUT/DELETE

  const url = new URL(request.url);
  const isSameOrigin = url.origin === self.location.origin;

  // Navegação de página (HTML) — Network-first
  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request));
    return;
  }

  if (!isSameOrigin) {
    // Recursos de terceiros (Google Maps, fontes): deixa passar direto pra rede.
    // Cachear a API do Maps pode servir versões desatualizadas de scripts críticos.
    return;
  }

  if (request.destination === 'image') {
    event.respondWith(cacheFirst(request, IMAGE_CACHE, MAX_IMAGE_ENTRIES));
    return;
  }

  // Demais recursos do próprio app (manifest.json, ícones não-imagem, etc.)
  event.respondWith(staleWhileRevalidate(request, RUNTIME_CACHE));
});

// ============================================================
// ESTRATÉGIAS DE CACHE
// ============================================================

async function networkFirst(request) {
  try {
    const fresh = await fetch(request);
    if (fresh && fresh.ok) {
      const cache = await caches.open(SHELL_CACHE);
      cache.put(request, fresh.clone()).catch(() => {});
    }
    return fresh;
  } catch (err) {
    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;

    const shellFallback = await caches.match('./index.html');
    if (shellFallback) return shellFallback;

    const offline = await caches.match('./offline.html');
    if (offline) return offline;

    return new Response('Você está offline e esta página ainda não foi salva.', {
      status: 503,
      statusText: 'Offline',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
}

async function cacheFirst(request, cacheName, maxEntries) {
  try {
    const cached = await caches.match(request);
    if (cached) {
      // Atualiza em segundo plano sem bloquear a resposta (mantém a imagem fresca)
      fetch(request)
        .then((fresh) => {
          if (fresh && fresh.ok) {
            caches.open(cacheName).then((cache) => {
              cache.put(request, fresh.clone());
              trimCache(cacheName, maxEntries);
            });
          }
        })
        .catch(() => {});
      return cached;
    }

    const fresh = await fetch(request);
    if (fresh && fresh.ok) {
      const cache = await caches.open(cacheName);
      cache.put(request, fresh.clone()).catch(() => {});
      trimCache(cacheName, maxEntries);
    }
    return fresh;
  } catch (err) {
    // Sem cache e sem rede: devolve um placeholder simples em vez de quebrar o <img>
    return new Response(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300"><rect width="400" height="300" fill="#F4F1EC"/></svg>',
      { headers: { 'Content-Type': 'image/svg+xml' } }
    );
  }
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);

  const networkPromise = fetch(request)
    .then((fresh) => {
      if (fresh && fresh.ok) cache.put(request, fresh.clone());
      return fresh;
    })
    .catch(() => null);

  // Responde com o cache imediatamente se existir; senão espera a rede.
  return cached || (await networkPromise) || new Response('Recurso indisponível offline.', { status: 503 });
}

async function trimCache(cacheName, maxEntries) {
  try {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    if (keys.length > maxEntries) {
      await cache.delete(keys[0]); // remove o mais antigo (FIFO simples)
      trimCache(cacheName, maxEntries);
    }
  } catch (err) {
    console.error('[SW] Erro ao limpar cache de imagens:', err);
  }
}

// ============================================================
// NOTIFICAÇÕES — exibidas via registration.showNotification() pela página,
// e tratamos o clique para focar/abrir o app na tela certa.
// ============================================================
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const allClients = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = allClients.find((c) => c.url.includes(self.location.origin));
      if (existing) {
        existing.focus();
      } else {
        clients.openWindow('./index.html');
      }
    })()
  );
});

// Estrutura pronta para Web Push real (quando houver um backend com VAPID keys).
// Sem um servidor de push configurado, este evento nunca dispara sozinho —
// fica aqui documentado como base para uma futura migração (ver relatório, seção 4).
self.addEventListener('push', (event) => {
  if (!event.data) return;
  try {
    const data = event.data.json();
    event.waitUntil(
      self.registration.showNotification(data.title || 'Sorriso Supermercado', {
        body: data.body || '',
        icon: 'icons/icon-192.png',
        badge: 'icons/icon-192.png'
      })
    );
  } catch (err) {
    console.error('[SW] Erro ao processar push:', err);
  }
});
