/**
 * Sincroniza el pedido en armado con el servidor.
 *
 * Cada cambio local se sube (con una pequeña espera para juntar clics seguidos) y cada pocos
 * segundos se consulta si el pedido cambió desde otra compu del mismo usuario. Si cambió,
 * se llama a onRemote con el pedido nuevo para que la pantalla se actualice.
 */
(() => {
  const POLL_MS = 3000;
  const PUSH_DELAY_MS = 350;
  const RETRY_MS = 4000;

  function randomId() {
    try { return crypto.randomUUID(); } catch {}
    return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  }

  async function request(path, options = {}) {
    const opts = { credentials: 'include', cache: 'no-store', ...options };
    if (opts.body) {
      opts.headers = { 'Content-Type': 'application/json' };
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(path, opts);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  /**
   * mode: 'brasil' | 'mayorista'
   * getState(): { items, notes } con el pedido local actual.
   * onRemote({ items, notes, updatedAt }): llega un pedido nuevo desde otra compu.
   */
  function create({ mode, getState, onRemote }) {
    const clientId = randomId();
    let version = 0;
    let started = false;
    let dirty = false;
    let pushing = false;
    let pushTimer = null;
    let pollTimer = null;
    let polling = false;

    async function push() {
      clearTimeout(pushTimer);
      pushTimer = null;
      if (pushing) {
        pushTimer = setTimeout(push, PUSH_DELAY_MS);
        return;
      }
      pushing = true;
      dirty = false;
      const { items, notes } = getState();
      try {
        const res = await request('/api/cart', {
          method: 'PUT',
          body: { mode, items, notes, clientId }
        });
        if (Number(res?.version) > version) version = Number(res.version);
      } catch {
        dirty = true;
        if (!pushTimer) pushTimer = setTimeout(push, RETRY_MS);
      } finally {
        pushing = false;
      }
    }

    function changed() {
      if (!started) return;
      dirty = true;
      clearTimeout(pushTimer);
      pushTimer = setTimeout(push, PUSH_DELAY_MS);
    }

    async function poll() {
      if (!started || polling || document.hidden || dirty || pushing) return;
      polling = true;
      try {
        const res = await request(`/api/cart?mode=${encodeURIComponent(mode)}&since=${version}`);
        // Si mientras consultábamos hubo un cambio local, gana el cambio local.
        if (!res || res.unchanged || dirty || pushing) return;
        const remoteVersion = Number(res.version) || 0;
        if (remoteVersion <= version) return;
        version = remoteVersion;
        if (res.clientId === clientId) return;
        onRemote({
          items: Array.isArray(res.items) ? res.items : [],
          notes: String(res.notes || ''),
          updatedAt: res.updatedAt || null
        });
      } catch {
        // Sin conexión: se vuelve a intentar en la próxima vuelta.
      } finally {
        polling = false;
      }
    }

    function schedulePoll() {
      clearTimeout(pollTimer);
      pollTimer = setTimeout(async () => {
        await poll();
        schedulePoll();
      }, POLL_MS);
    }

    async function start() {
      try {
        const remote = await request(`/api/cart?mode=${encodeURIComponent(mode)}`);
        version = Number(remote?.version) || 0;
        started = true;
        const local = getState();
        const remoteHas = (remote?.items || []).length || String(remote?.notes || '').trim();
        const localHas = (local.items || []).length || String(local.notes || '').trim();
        if (version > 0 && (remoteHas || !localHas)) {
          // El servidor manda: es el pedido compartido entre las compus.
          onRemote({ items: remote.items || [], notes: String(remote.notes || ''), updatedAt: remote.updatedAt || null, initial: true });
        } else if (localHas) {
          // Primera vez: subimos lo que esta compu tenía guardado.
          changed();
        }
      } catch {
        started = true;
      }
      schedulePoll();
      document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
      window.addEventListener('focus', () => poll());
      // Si se cierra la pestaña con un cambio sin subir, lo mandamos igual.
      window.addEventListener('pagehide', () => {
        if (!dirty) return;
        const { items, notes } = getState();
        try {
          fetch('/api/cart', {
            method: 'PUT',
            credentials: 'include',
            keepalive: true,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode, items, notes, clientId })
          });
        } catch {}
      });
    }

    return { start, changed };
  }

  window.LupoCartSync = { create };
})();
