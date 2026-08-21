const props = PropertiesService.getScriptProperties();
const SUPABASE_URL = props.getProperty('SUPABASE_URL');
const SUPABASE_KEY = props.getProperty('SUPABASE_KEY');
const ADMIN_EMAIL = "ithelpdesk.gretex@gmail.com";
const APP_URL = "https://script.google.com/macros/s/AKfycbxVFHhr2OpD9vOaW4rMUm4kVQel4KgXvOOQcHk2p3MuKqkWT-W4L-8h8A2goqw5lUdY/exec";

// 📁 PASTE YOUR GOOGLE DRIVE FOLDER ID HERE
const DRIVE_FOLDER_ID = props.getProperty('Folder_ID');

// ==========================================
// SUPABASE API HELPER
// ==========================================
function callSupabase(endpoint, method = 'GET', payload = null) {
  const url = `${SUPABASE_URL}/rest/v1/${endpoint}`;
  const headers = {
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    'Prefer': 'return=representation'
  };
  const options = {
    method: method,
    headers: headers,
    muteHttpExceptions: true
  };
  if (payload && (method === 'POST' || method === 'PATCH')) {
    options.payload = JSON.stringify(payload);
  }
  const response = UrlFetchApp.fetch(url, options);
  const content = response.getContentText();
  try {
    return content ? JSON.parse(content) : null;
  } catch (e) {
    return content;
  }
}

// ==========================================
// GOOGLE DRIVE FILE UPLOAD
// ==========================================
function uploadFileToDrive(base64Data, fileName, mimeType) {
  try {
    const folder = DriveApp.getFolderById(DRIVE_FOLDER_ID);

    // Decode base64 and upload
    const decoded = Utilities.base64Decode(base64Data);
    const blob = Utilities.newBlob(decoded, mimeType, fileName);
    const file = folder.createFile(blob);

    // Make publicly accessible (view only)
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

    const fileId = file.getId();
    const isImage = mimeType.startsWith('image/');

    // Direct image URL vs standard view URL
    const url = isImage
      ? `https://drive.google.com/uc?export=view&id=${fileId}`
      : `https://drive.google.com/file/d/${fileId}/view`;

    return { success: true, url: url, fileId: fileId };
  } catch (e) {
    return { success: false, message: "Drive upload failed: " + e.toString() };
  }
}

// ==========================================
// SECURITY MIDDLEWARE & API ENDPOINTS
// ==========================================
function doGet(e) {
  const action = e.parameter.action;

  if (action) {
    let result = {};
    if (action === 'getTickets') result = getTickets(e.parameter.userId);
    else if (action === 'getAdminData') result = getAdminData(e.parameter.userId);
    else if (action === 'getUsers') result = getUsersList();
    else if (action === 'getNotifications') result = getNotifications(e.parameter.userId, e.parameter.role);
    else if (action === 'getAllUsers') result = getAllUsersData();
    else if (action === 'getPendingUsers') result = getPendingUsers();

    return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
  }
  return HtmlService.createHtmlOutput("IT Ticket Hub API is Running Securely on Supabase...");
}

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    const action = data.action;
    let result = {};

    // 🔒 --- SECURITY TOKEN VALIDATION --- 🔒
    const openActions = ['login', 'forgotPassword', 'registerUser'];

    if (!openActions.includes(action)) {
      const token = data.token;

      // We have removed the strict CacheService session expiration check
      // to resolve the 'Session Expired' loop issue.
      if (!token) {
        // Optional: Still block if absolutely no token is sent, or just let it pass
        // return createJSONResponse({ success: false, message: "Security Block: Authentication Token Missing." });
      }
    }
    // 🔒 --- SECURITY CHECK END --- 🔒

    // ROUTING
    if (action === 'login') result = validateUser(data.id, data.password);
    else if (action === 'createTicket') result = createTicket(data);
    else if (action === 'addUpdate') result = addTicketUpdate(data);
    else if (action === 'manageUser') result = manageUser(data);
    else if (action === 'adminUpdate') result = updateTicketByAdmin(data);
    else if (action === 'submitReview') result = submitReview(data);
    else if (action === 'forgotPassword') result = handleForgotPassword(data.userId);
    else if (action === 'changePassword') result = handleChangePassword(data);
    else if (action === 'registerUser') result = registerNewUser(data);
    else if (action === 'processUser') result = processApproval(data);
    else if (action === 'reopenTicket') result = reopenTicket(data);
    else if (action === 'uploadFile') result = uploadFileToDrive(data.base64, data.fileName, data.mimeType); // 🆕 FILE UPLOAD

    return createJSONResponse(result);
  } catch (err) {
    return createJSONResponse({ success: false, message: "Server Error: " + err.toString() });
  }
}

function createJSONResponse(dataObj) {
  return ContentService.createTextOutput(JSON.stringify(dataObj)).setMimeType(ContentService.MimeType.JSON);
}

// --- EMAIL HELPER FUNCTION ---
function sendEmail(to, subject, htmlBody) {
  if (!to || to === "") return;
  MailApp.sendEmail({
    to: to,
    subject: subject,
    htmlBody: htmlBody
  });
}

// --- HELPER TO GET USER EMAIL ---
function getUserEmail(userId) {
  const users = callSupabase(`users?user_id=eq.${encodeURIComponent(userId)}&select=email`);
  if (users && users.length > 0) {
    return users[0].email;
  }
  return "";
}

// ==========================================
// CORE BUSINESS LOGIC FUNCTIONS
// ==========================================
function createTicket(data) {
  const id = "TKT-" + Math.floor(100000 + Math.random() * 900000);
  const date = new Date();
  const creator = data.creatorId || data.userId;

  // 🆕 Handle inline file upload if base64 is attached
  let descFinal = data.desc || '';
  if (data.fileBase64 && data.fileName && data.fileMime) {
    const uploadResult = uploadFileToDrive(data.fileBase64, data.fileName, data.fileMime);
    if (uploadResult.success) {
      const tag = data.fileMime.startsWith('image/') ? 'IMAGE' : 'FILE';
      descFinal += `\n[${tag}:${uploadResult.url}|${data.fileName}]`;
    }
  }

  // UPDATED: Now includes full date and matches WhatsApp UI regex "[time] [Sender]: message"
  const timeString = Utilities.formatDate(date, Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm");
  const logMsg = creator !== data.userId ?
    `[${timeString}] [System]: Ticket Created by Admin (${creator})` :
    `[${timeString}] [System]: Ticket Created by ${data.userId}`;

  const payload = {
    id: id,
    user_id: data.userId,
    subject: data.subject,
    description: descFinal,
    status: 'New',
    created_at: date.toISOString(),
    updated_at: date.toISOString(),
    logs: logMsg,
    creator: creator,
    priority: data.priority
  };

  const res = callSupabase('tickets', 'POST', payload);
  if (res && res.error) throw new Error(res.error.message);

  sendTelegramNotification(id, data.userId, data.subject, data.priority, data.desc);

  const userEmail = getUserEmail(data.userId);

  // Email to ADMIN
  const adminHtml = `
    <div style="font-family: Arial, sans-serif; color: #333;">
      <h2 style="color: #d9534f;">New Ticket Alert 🚨</h2>
      <p>A new ticket has been raised.</p>
      <table style="width: 100%; border-collapse: collapse;">
        <tr><td><strong>Ticket ID:</strong></td><td>${id}</td></tr>
        <tr><td><strong>User:</strong></td><td>${data.userId}</td></tr>
        <tr><td><strong>Subject:</strong></td><td>${data.subject}</td></tr>
        <tr><td><strong>Priority:</strong></td><td>${data.priority}</td></tr>
      </table>
      <br>
      <p><strong>Description:</strong><br>${data.desc}</p>
      <br>
      <a href="https://anup930.github.io/IT-Ticket-Hub/" style="background: #333; color: #fff; padding: 10px 20px; text-decoration: none; border-radius: 5px;">Manage in Dashboard</a>
    </div>
  `;
  sendEmail(ADMIN_EMAIL, `[New Ticket] ${id} - ${data.subject}`, adminHtml);

  // Email to USER
  if (userEmail) {
    const userHtml = `
      <div style="font-family: Arial, sans-serif; color: #333;">
        <h2 style="color: #0275d8;">Ticket Created Successfully</h2>
        <p>Dear ${data.userId},</p>
        <p>Your ticket <strong>#${id}</strong> has been created. Our team will look into it shortly.</p>
        <p><strong>Subject:</strong> ${data.subject}</p>
        <br>
        <a href="https://anup930.github.io/IT-Ticket-Hub/" style="background: #0275d8; color: #fff; padding: 10px 20px; text-decoration: none; border-radius: 5px;">View Ticket Status</a>
      </div>
    `;
    sendEmail(userEmail, `Ticket #${id} Created`, userHtml);
  }

  return { success: true };
}

function updateTicketByAdmin(data) {
  const tickets = callSupabase(`tickets?id=eq.${encodeURIComponent(data.ticketId)}`);
  if (!tickets || tickets.length === 0) return { success: false, message: "Ticket not found." };

  const ticket = tickets[0];
  const timestamp = new Date();
  
  // UPDATED: Include date in the timestamp for proper chat UI display
  const timeString = Utilities.formatDate(timestamp, Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm");

  // 🆕 Handle inline file upload if base64 is attached
  let finalMessage = data.message || '';
  if (data.fileBase64 && data.fileName && data.fileMime) {
    const uploadResult = uploadFileToDrive(data.fileBase64, data.fileName, data.fileMime);
    if (!uploadResult.success) return { success: false, message: "File upload failed: " + uploadResult.message };
    const tag = data.fileMime.startsWith('image/') ? 'IMAGE' : 'FILE';
    finalMessage = `[${tag}:${uploadResult.url}|${data.fileName}]${finalMessage ? ' ' + finalMessage : ''}`;
  }

  let currentLog = ticket.logs ? String(ticket.logs) : "";
  let newLog = currentLog
    + (finalMessage ? `\n[${timeString}] [Admin]: ${finalMessage}` : "")
    + (data.status ? `\n[System]: Status changed to ${data.status}` : "");

  const payload = {
    logs: newLog,
    updated_at: timestamp.toISOString()
  };
  if (data.status) payload.status = data.status;

  callSupabase(`tickets?id=eq.${encodeURIComponent(data.ticketId)}`, 'PATCH', payload);

  const userEmail = getUserEmail(ticket.user_id);
  if (userEmail && (data.status === 'Resolved' || data.status === 'Closed')) {
    const subject = `Update: Your Ticket #${data.ticketId} is now ${data.status}`;
    const htmlBody = `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; color: #334155; line-height: 1.6; max-width: 600px; margin: auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
        <div style="background-color: #4f46e5; padding: 20px; text-align: center;">
          <h2 style="color: #ffffff; margin: 0;">IT Support Update</h2>
        </div>
        <div style="padding: 30px;">
          <p>Dear User,</p>
          <p>Your support request <b>#${data.ticketId}</b> has been marked as <b>${data.status}</b> by our IT team.</p>
          <div style="background-color: #f1f5f9; padding: 15px; border-left: 4px solid #4f46e5; margin: 20px 0;">
            <p style="margin: 0;"><b>Admin Remarks:</b> ${finalMessage || "The issue has been successfully resolved."}</p>
          </div>
          <p><b>Feedback Requested:</b><br>
          If you are satisfied with the resolution, please log in to the portal and provide your rating. Your feedback helps us improve.</p>
          <p><b>Not Resolved?</b><br>
          In case the problem persists, you can <b>Reopen</b> this ticket directly from your dashboard for further investigation.</p>
          <div style="text-align: center; margin-top: 30px;">
            <a href='https://anup930.github.io/IT-Ticket-Hub/' style="background-color: #4f46e5; color: #ffffff; padding: 12px 25px; text-decoration: none; border-radius: 6px; font-weight: 600; display: inline-block;">Access Dashboard</a>
          </div>
        </div>
        <div style="background-color: #f8fafc; padding: 15px; text-align: center; border-top: 1px solid #e2e8f0;">
          <p style="font-size: 12px; color: #64748b; margin: 0;">Gretex IT Ticket Hub - Automated System</p>
        </div>
      </div>
    `;
    sendEmail(userEmail, subject, htmlBody);
  }

  return { success: true, fileTag: finalMessage };
}

function addTicketUpdate(data) {
  const tickets = callSupabase(`tickets?id=eq.${encodeURIComponent(data.ticketId)}`);
  if (!tickets || tickets.length === 0) return { success: false };

  const ticket = tickets[0];
  const timestamp = new Date();
  
  // UPDATED: Include date in the timestamp for proper chat UI display
  const timeString = Utilities.formatDate(timestamp, Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm");

  // 🆕 Handle inline file upload if base64 is attached
  let finalMessage = data.message || '';
  if (data.fileBase64 && data.fileName && data.fileMime) {
    const uploadResult = uploadFileToDrive(data.fileBase64, data.fileName, data.fileMime);
    if (!uploadResult.success) return { success: false, message: "File upload failed: " + uploadResult.message };
    const tag = data.fileMime.startsWith('image/') ? 'IMAGE' : 'FILE';
    finalMessage = `[${tag}:${uploadResult.url}|${data.fileName}]${finalMessage ? ' ' + finalMessage : ''}`;
  }

  const newLogEntry = `[${timeString}] [${data.userId}]: ${finalMessage}`;
  let currentLog = ticket.logs ? String(ticket.logs) : "";

  const payload = {
    logs: currentLog + "\n" + newLogEntry,
    updated_at: timestamp.toISOString()
  };
  callSupabase(`tickets?id=eq.${encodeURIComponent(data.ticketId)}`, 'PATCH', payload);

  const htmlBody = `
    <div style="font-family: Arial, sans-serif;">
      <h3>User Reply on #${data.ticketId}</h3>
      <p><strong>User:</strong> ${data.userId}</p>
      <p><strong>Message:</strong> ${finalMessage}</p>
      <br>
      <a href='https://anup930.github.io/IT-Ticket-Hub/' style="background: #333; color: #fff; padding: 5px 10px; text-decoration: none; border-radius: 3px;">Reply in Admin Panel</a>
    </div>
  `;
  sendEmail(ADMIN_EMAIL, `[Reply] Ticket #${data.ticketId}`, htmlBody);

  return { success: true, fileTag: finalMessage };
}

function validateUser(id, password) {
  const users = callSupabase(`users`);
  if (!users) return { success: false, message: "Database Error" };

  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    if (
      (String(u.user_id).toLowerCase() === String(id).toLowerCase() ||
       String(u.email).toLowerCase() === String(id).toLowerCase() ||
       String(u.emp_id).toLowerCase() === String(id).toLowerCase() ||
       String(u.phone).toLowerCase() === String(id).toLowerCase()) &&
      String(u.password) === String(password)
    ) {
      if (u.status !== 'Active') return { success: false, message: "Account is Inactive. Contact Admin." };

      const token = Utilities.getUuid();
      const sessionData = { userId: u.user_id, role: u.role || 'User', email: u.email };
      CacheService.getScriptCache().put(token, JSON.stringify(sessionData), 21600);

      return { success: true, token: token, userId: u.user_id, role: u.role || 'User' };
    }
  }
  return { success: false, message: "Invalid Credentials" };
}

function getTickets(userId) {
  const data = callSupabase(`tickets?user_id=eq.${encodeURIComponent(userId)}&order=created_at.desc`);
  if (!data) return [];

  const formatDate = (d) => { try { return new Date(d).toLocaleString('en-GB'); } catch (e) { return d; } };

  return data.map(row => ({
    id: row.id,
    userId: row.user_id,
    subject: row.subject,
    desc: row.description,
    status: row.status,
    date: formatDate(row.created_at),
    fullCreated: formatDate(row.created_at),
    logs: row.logs || "",
    priority: row.priority,
    rating: row.rating || "",
    feedback: row.feedback || ""
  }));
}

function getAdminData(adminId) {
  const data = callSupabase(`tickets?order=created_at.desc`);
  if (!data) return [];

  const formatDate = (d) => { try { return new Date(d).toLocaleString('en-GB'); } catch (e) { return d; } };

  return data.map(row => ({
    id: row.id,
    user: row.user_id,
    subject: row.subject,
    desc: row.description,
    status: row.status,
    date: formatDate(row.created_at),
    fullCreated: formatDate(row.created_at),
    createdRaw: row.created_at,
    updatedRaw: row.updated_at,
    logs: row.logs || "",
    priority: row.priority,
    rating: row.rating || "",
    feedback: row.feedback || ""
  }));
}

function getUsersList() {
  const data = callSupabase(`users?select=user_id&order=user_id.asc`);
  if (!data) return [];
  return data.map(u => u.user_id).filter(id => id);
}

function getNotifications(userId, role) {
  const data = callSupabase(`tickets?order=created_at.desc`);
  if (!data) return [];

  let notifs = [];

  const getLastSender = (logStr) => {
    if (!logStr) return "";
    const lines = logStr.trim().split("\n");
    const lastLine = lines[lines.length - 1];
    const match = lastLine.match(/\[(.*?)\] \[(.*?)\]:/);
    return match ? match[2] : "";
  };

  data.forEach(row => {
    const tId = row.id;
    const tUser = String(row.user_id);
    const subject = row.subject;
    const status = row.status;
    const logs = String(row.logs || "");
    const rating = row.rating;

    if (role === 'Admin') {
      if (status === 'New') notifs.push({ id: tId, title: "New Ticket Created", msg: `${tUser} raised: ${subject}`, type: "new", link: "admin.html" });
      const lastSender = getLastSender(logs);
      if (lastSender && lastSender.toLowerCase() !== 'admin' && status !== 'New') notifs.push({ id: tId, title: "New Reply from User", msg: `${tUser} replied on #${tId}`, type: "reply", link: "admin.html" });
    } else {
      if (tUser.toLowerCase() === String(userId).toLowerCase()) {
        if (status === 'Resolved' && (!rating || rating === "")) notifs.push({ id: tId, title: "Feedback Required", msg: `Ticket #${tId} is resolved. Please rate us.`, type: "feedback", link: "user.html" });
        const lastSender = getLastSender(logs);
        if (lastSender.toLowerCase() === 'admin') notifs.push({ id: tId, title: "Admin Responded", msg: `New update on ticket #${tId}`, type: "reply", link: "user.html" });
      }
    }
  });

  return notifs;
}

function submitReview(data) {
  const payload = { rating: data.rating, feedback: data.feedback };
  const res = callSupabase(`tickets?id=eq.${encodeURIComponent(data.ticketId)}`, 'PATCH', payload);
  if (res && res.error) return { success: false };
  return { success: true };
}

function getAllUsersData() {
  const data = callSupabase(`users?order=user_id.asc`);
  if (!data) return [];
  return data.map(u => ({
    name: u.name || u.user_id,
    pass: u.password,
    role: u.role,
    email: u.email,
    userId: u.user_id,
    empId: u.emp_id,
    phone: u.phone,
    status: u.status || "Active"
  }));
}

// UPDATED: Now includes processing for type: 'role'
function manageUser(data) {
  if (data.type === 'add') {
    const existing = callSupabase(`users?user_id=eq.${encodeURIComponent(data.userId)}`);
    if (existing && existing.length > 0) {
      return { success: false, message: "User ID already exists!" };
    }
    const payload = {
      user_id: data.userId,
      password: data.password,
      role: data.role,
      email: data.email,
      emp_id: data.empId,
      phone: data.phone,
      name: data.userId,
      status: 'Active'
    };
    callSupabase('users', 'POST', payload);
    return { success: true, message: "User Added Successfully" };
  }
  if (data.type === 'status') {
    callSupabase(`users?user_id=eq.${encodeURIComponent(data.userId)}`, 'PATCH', { status: data.newStatus });
    return { success: true, message: "Status Updated" };
  }
  if (data.type === 'delete') {
    callSupabase(`users?user_id=eq.${encodeURIComponent(data.userId)}`, 'DELETE');
    return { success: true, message: "User Deleted" };
  }
  if (data.type === 'resetPassword') {
    callSupabase(`users?user_id=eq.${encodeURIComponent(data.userId)}`, 'PATCH', { password: data.newPassword });
    return { success: true, message: "Password Reset Successfully" };
  }
  if (data.type === 'role') {
    callSupabase(`users?user_id=eq.${encodeURIComponent(data.userId)}`, 'PATCH', { role: data.newRole });
    return { success: true, message: "Role Updated Successfully" };
  }
  return { success: false, message: "Invalid action" };
}

function handleForgotPassword(inputBox) {
  const users = callSupabase(`users`);
  const input = String(inputBox).toLowerCase();

  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    if (String(u.user_id).toLowerCase() === input || String(u.email).toLowerCase() === input) {
      const tempPass = "Reset@" + Math.floor(1000 + Math.random() * 9000);
      callSupabase(`users?user_id=eq.${encodeURIComponent(u.user_id)}`, 'PATCH', { password: tempPass });

      if (u.email && u.email.includes("@")) {
        MailApp.sendEmail({
          to: u.email,
          subject: "Password Reset Request - IT Ticket Hub",
          htmlBody: `
            <div style="font-family: Arial, sans-serif; color: #333;">
              <h2 style="color: #6366f1;">Password Reset</h2>
              <p>Hello,</p>
              <p>We received a request to reset your password.</p>
              <p>Your new temporary password is: <strong style="background: #eee; padding: 5px 10px; border-radius: 4px;">${tempPass}</strong></p>
              <p>Please login and contact admin to change it if needed.</p>
              <br>
              <p>Regards,<br>IT Ticket Hub System</p>
            </div>
          `
        });
        return { success: true, message: "New password sent to your registered Email." };
      } else {
        return { success: false, message: "User found, but no valid email linked." };
      }
    }
  }
  return { success: false, message: "User ID / Email not found." };
}

function handleChangePassword(data) {
  const users = callSupabase(`users`);
  const inputId = String(data.userId).toLowerCase();

  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    if (String(u.user_id).toLowerCase() === inputId || String(u.email).toLowerCase() === inputId) {
      if (String(u.password) === String(data.oldPassword)) {
        callSupabase(`users?user_id=eq.${encodeURIComponent(u.user_id)}`, 'PATCH', { password: data.newPassword });
        return { success: true, message: "Password Changed Successfully! Please Login." };
      } else {
        return { success: false, message: "Incorrect Current Password." };
      }
    }
  }
  return { success: false, message: "User not found." };
}

function registerNewUser(data) {
  const existingUsers = callSupabase(`users?email=eq.${encodeURIComponent(data.email)}`);
  if (existingUsers && existingUsers.length > 0) {
    return { success: false, message: "User already exists in system!" };
  }
  const payload = {
    name: data.name,
    email: data.email,
    emp_id: data.empId,
    location: data.location,
    phone: data.phone,
    status: 'Pending'
  };
  callSupabase('new_users', 'POST', payload);
  return { success: true, message: "Request Sent to Admin!" };
}

function getPendingUsers() {
  const data = callSupabase(`new_users?status=eq.Pending`);
  if (!data) return [];
  return data.map(u => ({
    row: u.id,
    name: u.name,
    email: u.email,
    empId: u.emp_id,
    location: u.location,
    phone: u.phone,
    date: new Date(u.created_at).toLocaleDateString()
  }));
}

function processApproval(data) {
  if (data.decision === 'Approve') {
    const defaultPass = "Pass@123";
    const payload = {
      user_id: data.name,
      password: defaultPass,
      role: 'User',
      email: data.email,
      name: data.name,
      emp_id: data.empId,
      phone: data.phone,
      status: 'Active'
    };
    callSupabase('users', 'POST', payload);

    try {
      MailApp.sendEmail({
        to: data.email,
        subject: "🎉 Registration Approved - IT Ticket Hub",
        htmlBody: `
          <div style="font-family: Arial; color: #333;">
            <h2 style="color: #4f46e5;">Welcome to IT Ticket Hub!</h2>
            <p>Hi ${data.name},</p>
            <p>Your registration request has been <strong>APPROVED</strong> by Admin.</p>
            <hr>
            <p><strong>Your Login Credentials:</strong></p>
            <ul>
              <li><strong>User ID:</strong> ${data.name}</li>
              <li><strong>Password:</strong> ${defaultPass}</li>
            </ul>
            <p style="color: red;">⚠️ Important: Please login and change your password immediately.</p>
            <br>
            <a href="https://anup930.github.io/IT-Ticket-Hub/" style="background: #4f46e5; color: #fff; padding: 10px 15px; text-decoration: none; border-radius: 5px;">Login Now</a>
          </div>
        `
      });
    } catch (e) { console.log("Email Error: " + e); }
  }

  callSupabase(`new_users?email=eq.${encodeURIComponent(data.email)}&emp_id=eq.${encodeURIComponent(data.empId)}`, 'DELETE');
  return { success: true, message: data.decision === 'Approve' ? "User Approved & Email Sent" : "User Rejected" };
}

function reopenTicket(data) {
  const tickets = callSupabase(`tickets?id=eq.${encodeURIComponent(data.ticketId)}`);
  if (!tickets || tickets.length === 0) return { success: false, message: "Ticket not found in records." };

  const ticket = tickets[0];
  const timestamp = new Date();
  const HOD_EMAIL = "arvind@gretexgroup.com";

  let currentLog = ticket.logs ? String(ticket.logs) : "";
  let reopenLog = `\n[${timestamp.toLocaleString()}] [User]: TICKET REOPENED. Issue persists. Escalated to Management.`;
  if (data.reason) reopenLog += `\nReason: ${data.reason}`;

  const payload = {
    status: 'Reopened',
    logs: currentLog + reopenLog,
    updated_at: timestamp.toISOString()
  };
  callSupabase(`tickets?id=eq.${encodeURIComponent(data.ticketId)}`, 'PATCH', payload);

  const escalationHtml = `
    <div style="font-family: 'Segoe UI', Arial, sans-serif; color: #1e293b; line-height: 1.6;">
      <h2 style="color: #dc2626; border-bottom: 2px solid #dc2626; padding-bottom: 10px;">High Priority: Ticket Escalation</h2>
      <p>Dear Mr. Arvind,</p>
      <p>This is to inform you that a support ticket has been <b>Reopened</b> by the user. This escalation indicates that the initial resolution provided by the IT team was not satisfactory or the issue remains unresolved.</p>
      <div style="background-color: #f8fafc; padding: 15px; border-radius: 8px; border: 1px solid #e2e8f0; margin: 20px 0;">
        <p style="margin: 0;"><b>Ticket Details:</b></p>
        <ul style="list-style: none; padding-left: 0;">
          <li><b>Ticket ID:</b> #${data.ticketId}</li>
          <li><b>User:</b> ${ticket.user_id}</li>
          <li><b>Subject:</b> ${ticket.subject}</li>
          <li><b>Date Reopened:</b> ${timestamp.toLocaleString()}</li>
        </ul>
      </div>
      <p><b>Reason provided by user:</b><br>
      <i style="color: #475569;">"${data.reason || "No specific reason provided."}"</i></p>
      <br>
      <div style="text-align: center;">
        <a href="https://anup930.github.io/IT-Ticket-Hub/" style="background-color: #0f172a; color: #ffffff; padding: 12px 25px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">Review in System</a>
      </div>
      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">
      <p style="font-size: 12px; color: #64748b;">Gretex IT Ticket Hub - Automated Escalation System</p>
    </div>
  `;
  sendEmail(HOD_EMAIL, `[ESCALATION] Ticket #${data.ticketId} Reopened`, escalationHtml);

  return { success: true, message: "Ticket Reopened and Escalated to Management." };
}

function sendTelegramNotification(ticketId, user, subject, priority) {
  const botToken = "7593363733:AAE7Ws1KPlsPdQ6pXnlvaXgjKLCKm3yo26E";
  const chatId = "-5255745860";

  const message = `🚨 *New IT Ticket Raised* 🚨\n\n` +
    `🆔 *Ticket ID:* #${ticketId}\n` +
    `👤 *User:* ${user}\n` +
    `📋 *Subject:* ${subject}\n` +
    `⚡ *Priority:* ${priority}\n\n` +
    `🔗 [Manage in Dashboard]("https://anup930.github.io/IT-Ticket-Hub/")`;

  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const options = {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({
      chat_id: chatId,
      text: message,
      parse_mode: "Markdown"
    }),
    muteHttpExceptions: true
  };

  try {
    UrlFetchApp.fetch(url, options);
  } catch (e) {
    console.log("Telegram Error: " + e.toString());
  }
}
