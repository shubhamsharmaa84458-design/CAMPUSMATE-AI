// Initialize a global fetch wrapper that injects Authorization: Bearer <token>
// The legacy campusmate_token key is retained so existing sessions keep working.
(function() {
  if (typeof window === 'undefined' || !window.fetch) return;
  try {
    const _orig = window.fetch.bind(window);
    window.fetch = async (input, init = {}) => {
      init = init || {};
      init.headers = init.headers || {};
      try {
        const token = localStorage.getItem('campusmate_token');
        const existingAuth = init.headers['Authorization'] || init.headers['authorization'] || '';
        if (token && (!existingAuth || !existingAuth.toString().startsWith('Bearer '))) {
          init.headers['Authorization'] = `Bearer ${token}`;
        }
      } catch {
        // ignore storage errors
      }
      return _orig(input, init);
    };
  } catch {
    // ignore
  }
})();
