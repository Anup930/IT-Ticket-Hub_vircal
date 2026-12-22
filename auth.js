// auth.js - Client-side session guard (backend enforces authoritative auth & RBAC)

function decodeTokenPayload(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  try {
    let b64 = parts[0].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) b64 += '=';
    return JSON.parse(atob(b64));
  } catch (e) {
    return null;
  }
}

function clearAuthAndRedirect() {
  sessionStorage.clear();
  localStorage.removeItem('erp_security_token');
  window.location.replace('index.html');
}

function loadSession() {
  const token = localStorage.getItem('erp_security_token');
  const userStr = sessionStorage.getItem('user');
  if (!token || !userStr) {
    clearAuthAndRedirect();
    return { token: null, user: null };
  }

  let parsedUser = null;
  try {
    parsedUser = JSON.parse(userStr);
  } catch (e) {
    clearAuthAndRedirect();
    return { token: null, user: null };
  }

  if (!parsedUser || !parsedUser.userId || !parsedUser.role) {
    clearAuthAndRedirect();
    return { token: null, user: null };
  }

  const payload = decodeTokenPayload(token);
  if (payload && payload.exp && payload.exp <= Math.floor(Date.now() / 1000)) {
    clearAuthAndRedirect();
    return { token: null, user: null };
  }

  return { token: token, user: parsedUser };
}

const __session = loadSession();
const securityToken = __session.token;
const user = __session.user;

function requireRole(expectedRole) {
  if (!user) return false;
  if (user.role !== expectedRole) {
    window.location.replace(user.role === 'Admin' ? 'admin.html' : 'user.html');
    return false;
  }
  return true;
}

function logout() {
  clearAuthAndRedirect();
}
