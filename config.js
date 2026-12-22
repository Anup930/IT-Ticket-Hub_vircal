// Shared frontend configuration and safe helpers for IT Ticket Hub
const API_URL = "https://script.google.com/macros/s/AKfycbyaeo8FyKG_Z-CcqRgI59GDhDZbJNslkzO6zhaH7ATZaFRcsdyUJxIqpKNWvb5gZ0l1/exec";
const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024; // 2 MB

function escapeHtml(text) {
  if (text === null || text === undefined) return '';
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
  return String(text).replace(/[&<>"']/g, m => map[m]);
}

function sanitizeUrl(url) {
  if (!url) return '';
  try {
    const parsed = new URL(String(url).trim(), window.location.origin);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
  } catch (e) {
    return '';
  }
  return '';
}

function extractDriveFileId(url) {
  const s = String(url || '');
  const m1 = s.match(/drive\.google\.com\/uc\?[^#]*\bid=([a-zA-Z0-9_-]+)/i);
  if (m1) return m1[1];
  const m2 = s.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i);
  if (m2) return m2[1];
  const m3 = s.match(/drive\.google\.com\/thumbnail\?[^#]*\bid=([a-zA-Z0-9_-]+)/i);
  if (m3) return m3[1];
  return '';
}

function toDriveDisplayUrl(url) {
  const safe = sanitizeUrl(url);
  if (!safe) return '';
  const id = extractDriveFileId(safe);
  return id ? `https://drive.google.com/thumbnail?id=${encodeURIComponent(id)}&sz=w1000` : safe;
}

function toDriveViewUrl(url) {
  const safe = sanitizeUrl(url);
  if (!safe) return '';
  const id = extractDriveFileId(safe);
  return id ? `https://drive.google.com/file/d/${encodeURIComponent(id)}/view` : safe;
}

function getFileIcon(name) {
  const clean = String(name || '');
  const idx = clean.lastIndexOf('.');
  const ext = idx === -1 ? '' : clean.slice(idx + 1).toLowerCase();
  if (['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) return 'fa-image';
  if (ext === 'pdf') return 'fa-file-pdf';
  if (['doc', 'docx'].includes(ext)) return 'fa-file-word';
  if (['xls', 'xlsx'].includes(ext)) return 'fa-file-excel';
  return 'fa-file-alt';
}

function renderAttachmentHtml(type, rawUrl, rawName, isDesc) {
  const safeName = escapeHtml(rawName || 'attachment');
  const viewUrl = toDriveViewUrl(rawUrl);
  if (!viewUrl) return `<span>${safeName}</span>`;

  if (type === 'IMAGE') {
    const imgUrl = toDriveDisplayUrl(rawUrl);
    const cls = isDesc ? '' : 'chat-image';
    const style = isDesc
      ? ' style="max-width:180px; max-height:140px; border-radius:8px; margin-top:6px; border:1px solid #e2e8f0; cursor:pointer; display:block;"'
      : '';
    return `<a href="${escapeHtml(viewUrl)}" target="_blank" rel="noopener noreferrer"><img src="${escapeHtml(imgUrl)}" class="${cls}"${style} alt="${safeName}" title="${safeName}"></a>`;
  }
  const icon = getFileIcon(rawName);
  const marginStyle = isDesc ? ' style="margin-top:6px;"' : '';
  return `<a href="${escapeHtml(viewUrl)}" target="_blank" rel="noopener noreferrer" class="chat-file-link"${marginStyle}><i class="fas ${icon}"></i>${safeName}</a>`;
}

function renderDescWithAttachment(desc) {
  if (!desc) return '';
  const text = String(desc);
  const tagRegex = /\[(IMAGE|FILE):([^\]\|]+)\|([^\]]+)\]/g;
  let html = '';
  let lastIndex = 0;
  let match;

  while ((match = tagRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      html += escapeHtml(text.slice(lastIndex, match.index)).replace(/\n/g, '<br>');
    }
    html += renderAttachmentHtml(match[1], match[2], match[3], true);
    lastIndex = tagRegex.lastIndex;
  }
  if (lastIndex < text.length) {
    html += escapeHtml(text.slice(lastIndex)).replace(/\n/g, '<br>');
  }
  return html;
}

function renderChatMessageContent(msg) {
  const text = String(msg || '');
  const tagRegex = /^\[(IMAGE|FILE):([^\]\|]+)\|([^\]]+)\]([\s\S]*)$/;
  const match = text.match(tagRegex);
  if (match) {
    const extra = match[4].trim();
    const extraHtml = extra ? `<span>${escapeHtml(extra).replace(/\n/g, '<br>')}</span><br>` : '';
    return extraHtml + renderAttachmentHtml(match[1], match[2], match[3], false);
  }
  return `<span>${escapeHtml(text).replace(/\n/g, '<br>')}</span>`;
}

function extractDateAndTime(rawTime, fallbackDateKey) {
  const s = String(rawTime || '').trim();
  const mFull = s.match(/^(\d{2}\/\d{2}\/\d{4})[,\s]+(\d{2}:\d{2})(?::\d{2})?$/);
  if (mFull) {
    return { dateKey: mFull[1], timeLabel: mFull[2] };
  }
  const mTimeOnly = s.match(/^(\d{1,2}:\d{2})(?::\d{2})?$/);
  if (mTimeOnly) {
    return { dateKey: fallbackDateKey || '', timeLabel: mTimeOnly[1] };
  }
  if (s) {
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const yyyy = d.getFullYear();
      const hh = String(d.getHours()).padStart(2, '0');
      const min = String(d.getMinutes()).padStart(2, '0');
      return { dateKey: `${dd}/${mm}/${yyyy}`, timeLabel: `${hh}:${min}` };
    }
  }
  return { dateKey: fallbackDateKey || '', timeLabel: s };
}

function extractFallbackDateKey(fullCreated) {
  const s = String(fullCreated || '').trim();
  const m = s.match(/^(\d{2}\/\d{2}\/\d{4})/);
  if (m) return m[1];
  const d = new Date(s);
  if (!isNaN(d.getTime())) {
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    return `${dd}/${mm}/${d.getFullYear()}`;
  }
  return '';
}

function formatChatDateDivider(dateKey) {
  if (!dateKey) return '';
  const m = String(dateKey).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return String(dateKey);

  const msgDate = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  if (isNaN(msgDate.getTime())) return String(dateKey);

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 86400000);

  if (msgDate.getTime() === today.getTime()) return 'Today';
  if (msgDate.getTime() === yesterday.getTime()) return 'Yesterday';

  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${m[1]} ${months[msgDate.getMonth()]} ${m[3]}`;
}

function parseLogEntries(logs, fullCreated) {
  const fallbackDateKey = extractFallbackDateKey(fullCreated);
  const entries = [];
  if (!logs) return entries;

  const fullPattern = /^\[([^\]]+)\] \[([^\]]+)\]: (.*)$/;
  const legacySystemPattern = /^\[System\]: (.*)$/;
  let currentDateKey = fallbackDateKey;

  String(logs).split('\n').forEach(rawLine => {
    const line = rawLine.trim();
    if (!line) return;

    const mFull = line.match(fullPattern);
    if (mFull) {
      const parsedTime = extractDateAndTime(mFull[1], currentDateKey);
      if (parsedTime.dateKey) currentDateKey = parsedTime.dateKey;
      const sender = mFull[2].trim();
      entries.push({
        isSystem: sender.toLowerCase() === 'system',
        sender: sender,
        text: mFull[3],
        dateKey: parsedTime.dateKey,
        timeLabel: parsedTime.timeLabel
      });
      return;
    }

    const mSys = line.match(legacySystemPattern);
    if (mSys) {
      entries.push({
        isSystem: true,
        sender: 'System',
        text: mSys[1],
        dateKey: currentDateKey,
        timeLabel: ''
      });
      return;
    }

    if (entries.length > 0) {
      entries[entries.length - 1].text += '\n' + line;
    } else {
      entries.push({
        isSystem: false,
        sender: '',
        text: line,
        dateKey: currentDateKey,
        timeLabel: ''
      });
    }
  });

  return entries;
}

function renderChatWindow(win, logs, options) {
  const opts = options || {};
  const entries = parseLogEntries(logs, opts.fullCreated);
  win.innerHTML = '';

  if (entries.length === 0) {
    const fallbackDate = extractFallbackDateKey(opts.fullCreated);
    if (fallbackDate) {
      win.innerHTML += `<div class="chat-system-msg" style="margin:12px 0;"><span style="background:rgba(225,218,208,0.9);color:#54656f;font-weight:500;">${escapeHtml(formatChatDateDivider(fallbackDate))}</span></div>`;
    }
    win.innerHTML += '<div class="text-center mt-5 small text-muted"><i class="far fa-comment-dots" style="font-size:2rem;display:block;margin-bottom:8px;opacity:0.3;"></i>No conversation yet</div>';
    return;
  }

  let lastDateKey = '';
  let html = '';

  entries.forEach(entry => {
    if (entry.dateKey && entry.dateKey !== lastDateKey) {
      lastDateKey = entry.dateKey;
      html += `<div class="chat-system-msg" style="margin:12px 0;"><span style="background:rgba(225,218,208,0.9);color:#54656f;font-weight:500;">${escapeHtml(formatChatDateDivider(entry.dateKey))}</span></div>`;
    }

    if (entry.isSystem) {
      const timeSuffix = entry.timeLabel ? ` <small style="opacity:0.7;margin-left:6px;">${escapeHtml(entry.timeLabel)}</small>` : '';
      html += `<div class="chat-system-msg"><span><i class="fas fa-shield-alt me-1"></i>${escapeHtml(entry.text).replace(/\n/g, '<br>')}${timeSuffix}</span></div>`;
      return;
    }

    const isMe = opts.isMe ? Boolean(opts.isMe(entry.sender)) : false;
    const senderLabel = isMe
      ? (opts.meLabel || 'You')
      : escapeHtml(entry.sender || 'Unknown');
    const contentHtml = renderChatMessageContent(entry.text);

    html += `
      <div class="chat-bubble ${isMe ? 'chat-right' : 'chat-left'}">
        <div class="chat-sender">${senderLabel}</div>
        ${contentHtml}
        <div class="chat-time">${escapeHtml(entry.timeLabel)}</div>
      </div>`;
  });

  win.innerHTML = html;
  setTimeout(() => { win.scrollTop = win.scrollHeight; }, 60);
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    if (!file) {
      resolve(null);
      return;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      reject(new Error('File too large! Maximum size is 2MB.'));
      return;
    }
    const reader = new FileReader();
    reader.onload = (e) => {
      const parts = String(e.target.result || '').split(',');
      if (parts.length < 2) {
        reject(new Error('Could not read file.'));
        return;
      }
      resolve({ base64: parts[1], name: file.name, mimeType: file.type || 'application/octet-stream' });
    };
    reader.onerror = () => reject(new Error('Failed to read file.'));
    reader.readAsDataURL(file);
  });
}

function parseDateInputLocal(dateStr, endOfDay) {
  const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  if (endOfDay) {
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999);
  }
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
}

function generateStrongPasswordClient(length) {
  const len = Math.max(12, length || 12);
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = new Uint8Array(len - 2);
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += alphabet.charAt(bytes[i] % alphabet.length);
  }
  return out + '@9';
}

function apiRequest(payload, includeAuth = true) {
  const body = Object.assign({}, payload);
  if (includeAuth) {
    const token = localStorage.getItem('erp_security_token');
    if (token) body.token = token;
  }
  return fetch(API_URL, {
    method: 'POST',
    body: JSON.stringify(body)
  })
    .then(async res => {
      const text = await res.text();
      let data;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (e) {
        throw new Error('Unexpected server response.');
      }
      if (!res.ok) {
        throw new Error((data && data.message) || `Request failed (${res.status})`);
      }
      if (data && data.code === 'AUTH_REQUIRED' && includeAuth) {
        sessionStorage.clear();
        localStorage.removeItem('erp_security_token');
        window.location.replace('index.html');
        throw new Error(data.message || 'Session expired.');
      }
      return data;
    });
}

function requireArrayResponse(data, label) {
  if (Array.isArray(data)) return data;
  console.error(`Unexpected ${label || 'API'} response:`, data);
  let detail = '';
  if (data && typeof data === 'object' && data.message) {
    detail = data.message;
  } else {
    let preview = '';
    try { preview = JSON.stringify(data); } catch (e) { preview = String(data); }
    if (preview && preview.length > 200) preview = preview.slice(0, 200) + '...';
    detail = `Unexpected response while loading ${label || 'data'}: ${preview || 'empty'}`;
  }
  throw new Error(detail);
}

function splitSubcategories(str) {
  const seen = {};
  return String(str || '')
    .split(',')
    .map(s => s.trim())
    .filter(s => {
      if (!s) return false;
      const k = s.toLowerCase();
      if (seen[k]) return false;
      seen[k] = true;
      return true;
    });
}

function setupCategoryCascade(opts) {
  const catSel = document.getElementById(opts.categoryId);
  const subSel = document.getElementById(opts.subcategoryId);
  const chipsWrap = opts.chipsWrapId ? document.getElementById(opts.chipsWrapId) : null;
  const customWrap = document.getElementById(opts.customIssueWrapId);
  const customInput = document.getElementById(opts.customIssueInputId);
  const tatBox = document.getElementById(opts.tatBoxId);
  const frLabel = document.getElementById(opts.firstResponseTatId);
  const resLabel = document.getElementById(opts.resolutionTatId);
  const errorEl = opts.errorId ? document.getElementById(opts.errorId) : null;
  const onChange = typeof opts.onChange === 'function' ? opts.onChange : null;

  let categories = [];

  function syncChipActiveState() {
    if (!chipsWrap) return;
    const val = subSel.value;
    chipsWrap.querySelectorAll('.ng-issue-chip').forEach(btn => {
      btn.classList.toggle('selected', btn.dataset.value === val);
    });
  }

  function handleSubcategoryChange() {
    const isOther = subSel.value === '__OTHER__';
    if (customWrap) customWrap.classList.toggle('d-none', !isOther);
    if (customInput) {
      customInput.required = isOther;
      if (isOther) customInput.focus();
      else customInput.value = '';
    }
    syncChipActiveState();
    if (onChange) onChange();
  }

  function renderChips(issues) {
    if (!chipsWrap) return;
    chipsWrap.innerHTML = '';
    if (!issues.length) {
      chipsWrap.classList.add('d-none');
      return;
    }
    chipsWrap.classList.remove('d-none');

    issues.forEach((issue, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ng-issue-chip';
      btn.style.animationDelay = `${Math.min(idx * 28, 240)}ms`;
      btn.dataset.value = issue;
      btn.textContent = issue;
      chipsWrap.appendChild(btn);
    });

    const otherBtn = document.createElement('button');
    otherBtn.type = 'button';
    otherBtn.className = 'ng-issue-chip chip-other';
    otherBtn.style.animationDelay = `${Math.min(issues.length * 28, 260)}ms`;
    otherBtn.dataset.value = '__OTHER__';
    otherBtn.textContent = '+ Other';
    chipsWrap.appendChild(otherBtn);
  }

  if (chipsWrap) {
    chipsWrap.addEventListener('click', e => {
      const btn = e.target.closest('.ng-issue-chip');
      if (!btn || subSel.disabled) return;
      subSel.value = btn.dataset.value;
      handleSubcategoryChange();
    });
  }

  function populateSubcategories() {
    const selectedName = catSel.value;
    const cat = categories.find(c => c.categoryName === selectedName);
    subSel.innerHTML = '';
    if (chipsWrap) { chipsWrap.innerHTML = ''; chipsWrap.classList.add('d-none'); }
    if (customWrap) customWrap.classList.add('d-none');
    if (customInput) { customInput.value = ''; customInput.required = false; }

    if (!cat) {
      subSel.innerHTML = '<option value="">Select category first...</option>';
      subSel.disabled = true;
      if (tatBox) tatBox.classList.add('d-none');
      if (onChange) onChange();
      return;
    }

    subSel.disabled = false;
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = 'Select issue...';
    subSel.appendChild(defOpt);

    const issues = splitSubcategories(cat.subcategories);
    issues.forEach(issue => {
      const opt = document.createElement('option');
      opt.value = issue;
      opt.textContent = issue;
      subSel.appendChild(opt);
    });

    const otherOpt = document.createElement('option');
    otherOpt.value = '__OTHER__';
    otherOpt.textContent = 'Other (Specify below)';
    subSel.appendChild(otherOpt);

    renderChips(issues);

    if (tatBox && frLabel && resLabel) {
      frLabel.textContent = cat.firstResponseTat || '-';
      resLabel.textContent = cat.resolutionTat || '-';
      tatBox.classList.remove('d-none');
    }
    if (onChange) onChange();
  }

  subSel.addEventListener('change', handleSubcategoryChange);
  if (customInput) {
    customInput.addEventListener('input', () => { if (onChange) onChange(); });
  }
  catSel.addEventListener('change', populateSubcategories);

  function load() {
    catSel.innerHTML = '<option value="">Loading categories...</option>';
    subSel.innerHTML = '<option value="">Select category first...</option>';
    subSel.disabled = true;
    if (chipsWrap) { chipsWrap.innerHTML = ''; chipsWrap.classList.add('d-none'); }
    if (tatBox) tatBox.classList.add('d-none');
    if (errorEl) errorEl.classList.add('d-none');

    return apiRequest({ action: 'getCategories' })
      .then(data => {
        categories = requireArrayResponse(data, 'categories');
        catSel.innerHTML = '';
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = categories.length ? 'Select category...' : 'No active categories found';
        catSel.appendChild(placeholder);

        categories.forEach(c => {
          const opt = document.createElement('option');
          opt.value = c.categoryName;
          opt.textContent = c.categoryName;
          catSel.appendChild(opt);
        });
      })
      .catch(err => {
        console.error('Failed to load categories:', err);
        catSel.innerHTML = '<option value="">Categories unavailable</option>';
        if (errorEl) {
          errorEl.textContent = err.message || 'Could not load categories.';
          errorEl.classList.remove('d-none');
        }
      });
  }

  function getSelection() {
    const category = catSel.value.trim();
    const rawSub = subSel.value;
    const subcategory = rawSub === '__OTHER__'
      ? (customInput ? customInput.value.trim() : '')
      : rawSub.trim();
    return {
      category: category,
      subcategory: subcategory,
      subject: category ? (subcategory ? `${category} - ${subcategory}` : category) : ''
    };
  }

  function reset() {
    catSel.value = '';
    populateSubcategories();
  }

  return { load, getSelection, reset };
}

function setupNextGenTicketControls(opts) {
  const prioInput = document.getElementById(opts.priorityInputId);
  const prioGroup = document.getElementById(opts.priorityGroupId);
  const descInput = document.getElementById(opts.descInputId);
  const charCount = document.getElementById(opts.charCountId);
  const dropzone = document.getElementById(opts.dropzoneId);
  const fileInput = document.getElementById(opts.fileInputId);
  const previewWrap = document.getElementById(opts.previewWrapId);
  const fileErr = document.getElementById(opts.fileErrorId);
  const stepEls = (opts.stepIds || []).map(id => document.getElementById(id));
  const lineEls = (opts.lineIds || []).map(id => document.getElementById(id));
  const successOverlay = document.getElementById(opts.successOverlayId);
  const successIdEl = document.getElementById(opts.successTicketIdEl);
  const copyBtn = document.getElementById(opts.copyBtnId);

  let currentPreviewUrl = null;

  function setPriority(val) {
    if (prioInput) prioInput.value = val;
    if (prioGroup) {
      prioGroup.querySelectorAll('.ng-prio-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.priority === val);
      });
    }
  }

  if (prioGroup) {
    prioGroup.addEventListener('click', e => {
      const btn = e.target.closest('.ng-prio-btn');
      if (btn) setPriority(btn.dataset.priority);
    });
  }

  function updateCharCount() {
    if (charCount && descInput) {
      charCount.textContent = `${descInput.value.length} / 1000`;
    }
    updateStepper();
  }
  if (descInput) descInput.addEventListener('input', updateCharCount);

  function updateStepper() {
    if (!opts.getCascadeSelection || stepEls.length < 3) return;
    const sel = opts.getCascadeSelection();
    const s1Done = Boolean(sel.category);
    const s2Done = s1Done && Boolean(sel.subcategory);
    const s3Done = s2Done && Boolean(descInput && descInput.value.trim().length > 0);

    stepEls[0].className = 'ng-step ' + (s1Done ? 'done' : 'active');
    stepEls[1].className = 'ng-step ' + (s2Done ? 'done' : (s1Done ? 'active' : ''));
    stepEls[2].className = 'ng-step ' + (s3Done ? 'done' : (s2Done ? 'active' : ''));
    if (lineEls[0]) lineEls[0].classList.toggle('filled', s1Done);
    if (lineEls[1]) lineEls[1].classList.toggle('filled', s2Done);
  }

  function clearFile() {
    if (currentPreviewUrl) {
      URL.revokeObjectURL(currentPreviewUrl);
      currentPreviewUrl = null;
    }
    if (fileInput) fileInput.value = '';
    if (previewWrap) { previewWrap.innerHTML = ''; previewWrap.classList.add('d-none'); }
    if (fileErr) fileErr.classList.add('d-none');
  }

  function showFilePreview(file) {
    if (!previewWrap || !file) return;
    if (file.size > MAX_ATTACHMENT_BYTES) {
      clearFile();
      if (fileErr) {
        fileErr.textContent = 'File too large! Maximum size is 2MB.';
        fileErr.classList.remove('d-none');
      }
      return;
    }
    if (fileErr) fileErr.classList.add('d-none');
    if (currentPreviewUrl) { URL.revokeObjectURL(currentPreviewUrl); currentPreviewUrl = null; }

    const isImg = /^image\//i.test(file.type || '');
    const thumbHtml = isImg
      ? (() => {
          currentPreviewUrl = URL.createObjectURL(file);
          return `<img src="${escapeHtml(currentPreviewUrl)}" class="ng-file-thumb" alt="Preview">`;
        })()
      : `<div class="ng-file-icon-box"><i class="fas ${getFileIcon(file.name)}"></i></div>`;

    previewWrap.innerHTML = `
      <div class="ng-file-preview">
        ${thumbHtml}
        <div class="ng-file-meta">
          <div class="ng-file-name">${escapeHtml(file.name)}</div>
          <div class="ng-file-size">${(file.size / 1024).toFixed(1)} KB</div>
        </div>
        <button type="button" class="ng-file-remove" title="Remove file" aria-label="Remove file">
          <i class="fas fa-xmark"></i>
        </button>
      </div>
    `;
    previewWrap.classList.remove('d-none');
    const rmBtn = previewWrap.querySelector('.ng-file-remove');
    if (rmBtn) rmBtn.addEventListener('click', clearFile);
  }

  if (dropzone && fileInput) {
    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
    });
    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files[0]) showFilePreview(fileInput.files[0]);
      else clearFile();
    });
    ['dragenter', 'dragover'].forEach(evt => {
      dropzone.addEventListener(evt, e => { e.preventDefault(); dropzone.classList.add('dragover'); });
    });
    ['dragleave', 'drop'].forEach(evt => {
      dropzone.addEventListener(evt, e => { e.preventDefault(); dropzone.classList.remove('dragover'); });
    });
    dropzone.addEventListener('drop', e => {
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files[0]) {
        const dt = new DataTransfer();
        dt.items.add(files[0]);
        fileInput.files = dt.files;
        showFilePreview(files[0]);
      }
    });
  }

  if (copyBtn && successIdEl) {
    copyBtn.addEventListener('click', () => {
      const txt = successIdEl.textContent || '';
      if (navigator.clipboard && txt) {
        navigator.clipboard.writeText(txt).then(() => {
          copyBtn.innerHTML = '<i class="fas fa-check"></i>';
          setTimeout(() => { copyBtn.innerHTML = '<i class="far fa-copy"></i>'; }, 1200);
        }).catch(() => {});
      }
    });
  }

  function showSuccess(ticketId, onDone) {
    if (!successOverlay) {
      if (onDone) onDone();
      return;
    }
    if (successIdEl) successIdEl.textContent = ticketId ? `#${ticketId}` : 'Created';
    successOverlay.classList.add('active');
    setTimeout(() => {
      successOverlay.classList.remove('active');
      if (onDone) onDone();
    }, 1550);
  }

  function reset() {
    setPriority('Medium');
    clearFile();
    if (successOverlay) successOverlay.classList.remove('active');
    if (charCount) charCount.textContent = '0 / 1000';
    updateStepper();
  }

  setPriority('Medium');
  updateStepper();

  return { updateStepper, showSuccess, reset, clearFile };
}
