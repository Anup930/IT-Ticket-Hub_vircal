// auth.js

// --- 🔒 GLOBAL SECURITY CHECK 🔒 ---
const securityToken = localStorage.getItem("erp_security_token");
const userStr = sessionStorage.getItem("user");

// Agar token ya user session nahi hai, toh seedha login page par bhejo
if (!securityToken || !userStr) {
    window.location.href = "index.html";
}

// User details ko global variable banalo taaki page ke dusre scripts isko use kar sakein
const user = JSON.parse(userStr);

// --- 🔒 GLOBAL LOGOUT FUNCTION 🔒 ---
function logout() { 
    sessionStorage.clear(); 
    localStorage.removeItem("erp_security_token"); 
    window.location.href = "index.html"; 
}
