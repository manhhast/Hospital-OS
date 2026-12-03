import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canUpdateGlobalContextPolicy,
  evaluateMutationCsrfCheck,
  evaluateReportArchiveWritePolicy,
  resolveFileDownloadHeaders,
  validatePreferenceValue,
  validateUploadFileInput,
} from '../server/postgresSync';
import { resolveEffectiveUserAccess } from '../src/utils/rbac';

describe('HIGH Group 3: Strict Mutation CSRF Verification', () => {
  it('từ chối POST/PUT/DELETE nếu thiếu Origin + Referer hoặc Origin: null hoặc sai host', () => {
    assert.equal(
      evaluateMutationCsrfCheck({
        method: 'POST',
        host: 'cls.hospital.vn',
      }),
      false
    );
    assert.equal(
      evaluateMutationCsrfCheck({
        method: 'POST',
        origin: 'null',
        host: 'cls.hospital.vn',
      }),
      false
    );
    assert.equal(
      evaluateMutationCsrfCheck({
        method: 'PUT',
        origin: 'https://evil.example',
        host: 'cls.hospital.vn',
      }),
      false
    );
    assert.equal(
      evaluateMutationCsrfCheck({
        method: 'DELETE',
        referer: 'https://evil.example/attack.html',
        host: 'cls.hospital.vn',
      }),
      false
    );
    assert.equal(
      evaluateMutationCsrfCheck({
        method: 'POST',
        xRequestedWith: 'XMLHttpRequest',
        host: 'cls.hospital.vn',
      }),
      false
    );
  });

  it('cho phép yêu cầu an toàn (GET/HEAD) hoặc request hợp lệ có X-Requested-With, Bearer, hoặc khớp Origin/Referer', () => {
    assert.equal(evaluateMutationCsrfCheck({ method: 'GET' }), true);
    assert.equal(
      evaluateMutationCsrfCheck({
        method: 'POST',
        xRequestedWith: 'CLSWorkHub',
        host: 'cls.hospital.vn',
      }),
      true
    );
    assert.equal(
      evaluateMutationCsrfCheck({
        method: 'POST',
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.valid_token_payload',
        host: 'cls.hospital.vn',
      }),
      true
    );
    assert.equal(
      evaluateMutationCsrfCheck({
        method: 'PUT',
        origin: 'https://cls.hospital.vn',
        host: 'cls.hospital.vn',
      }),
      true
    );
    assert.equal(
      evaluateMutationCsrfCheck({
        method: 'POST',
        referer: 'https://cls.hospital.vn/reports',
        host: 'cls.hospital.vn',
      }),
      true
    );
  });
});

describe('HIGH Group 3: Global AI/Telegram Context & Sheet Settings RBAC', () => {
  const adminAccess = resolveEffectiveUserAccess({ id: 'USR-ADMIN', name: 'Admin', role: 'Admin' });
  const deptHeadAccess = resolveEffectiveUserAccess({
    id: 'USR-TK',
    name: 'Trưởng khoa',
    role: 'Manager',
    managementLevel: 'department_head',
  });
  const sectionHeadAccess = resolveEffectiveUserAccess({
    id: 'USR-BP',
    name: 'Trưởng bộ phận',
    role: 'Manager',
    managementLevel: 'section_head',
  });
  const staffAccess = resolveEffectiveUserAccess({
    id: 'USR-NV',
    name: 'Nhân viên',
    role: 'Staff',
  });

  it('chỉ Admin hoặc Trưởng/Phó khoa đang hoạt động mới được cập nhật ngữ cảnh AI/Telegram toàn cục', () => {
    assert.equal(canUpdateGlobalContextPolicy(adminAccess, { status: 'Active' }), true);
    assert.equal(canUpdateGlobalContextPolicy(deptHeadAccess, { status: 'Active' }), true);
    assert.equal(canUpdateGlobalContextPolicy(sectionHeadAccess, { status: 'Active' }), false);
    assert.equal(canUpdateGlobalContextPolicy(staffAccess, { status: 'Active' }), false);
    assert.equal(canUpdateGlobalContextPolicy(adminAccess, { status: 'Inactive' }), false);
  });

  it('từ chối tài khoản Staff hoặc Inactive khi ghi số liệu kho báo cáo (report-archive / cells)', () => {
    const staffRes = evaluateReportArchiveWritePolicy(staffAccess, { status: 'Active' });
    assert.equal(staffRes.allowed, false);
    if (!staffRes.allowed) assert.equal(staffRes.status, 403);

    const inactiveRes = evaluateReportArchiveWritePolicy(deptHeadAccess, { status: 'Inactive' });
    assert.equal(inactiveRes.allowed, false);

    assert.equal(evaluateReportArchiveWritePolicy(sectionHeadAccess, { status: 'Active' }).allowed, true);
    assert.equal(evaluateReportArchiveWritePolicy(adminAccess, { status: 'Active' }).allowed, true);
  });
});

describe('HIGH Group 3: Preferences Validation & File Upload/Download Security', () => {
  it('kiểm tra chặt chẽ giá trị preferences theo schema hợp lệ', () => {
    assert.equal(validatePreferenceValue('theme_mode', 'dark').valid, true);
    assert.equal(validatePreferenceValue('theme_mode', 'evil-script').valid, false);
    const yearsRes = validatePreferenceValue('known_report_years', [2026, 2025, 9999, 'abc', 2026]);
    assert.equal(yearsRes.valid, true);
    if (yearsRes.valid) {
      assert.deepEqual(yearsRes.value, [2025, 2026]);
    }
    assert.equal(validatePreferenceValue('known_report_years', { bad: true }).valid, false);
  });

  it('chặn upload file HTML/SVG/JS/EXE và ép sandbox + attachment an toàn khi tải xuống', () => {
    const svgUpload = validateUploadFileInput({
      filename: 'payload.svg',
      mimeType: 'image/svg+xml',
      scope: 'chat',
      dataBase64: Buffer.from('<svg onload="alert(1)"/>').toString('base64'),
    });
    assert.equal(svgUpload.valid, false);
    if (!svgUpload.valid) assert.equal(svgUpload.status, 400);

    const htmlUpload = validateUploadFileInput({
      filename: '../../shell.html',
      mimeType: 'text/html',
      scope: 'documents',
      dataBase64: Buffer.from('<script>alert(1)</script>').toString('base64'),
    });
    assert.equal(htmlUpload.valid, false);

    const exeUpload = validateUploadFileInput({
      filename: 'update.exe',
      mimeType: 'application/octet-stream',
      scope: 'documents',
      dataBase64: Buffer.from('MZ9000').toString('base64'),
    });
    assert.equal(exeUpload.valid, false);

    const pdfUpload = validateUploadFileInput({
      filename: '../SOP Xét Nghiệm 2026.pdf',
      mimeType: 'application/pdf',
      scope: 'documents',
      dataBase64: Buffer.from('%PDF-1.7 sample').toString('base64'),
    });
    assert.equal(pdfUpload.valid, true);
    if (pdfUpload.valid) {
      assert.equal(pdfUpload.filename, 'SOP Xét Nghiệm 2026.pdf');
      assert.equal(pdfUpload.scope, 'documents');
    }

    const legacySvgHeaders = resolveFileDownloadHeaders({
      filename: 'old.svg',
      mimeType: 'image/svg+xml',
      forceDownload: false,
    });
    assert.equal(legacySvgHeaders['Content-Type'], 'application/octet-stream');
    assert.ok(legacySvgHeaders['Content-Disposition'].startsWith('attachment;'));
    assert.equal(legacySvgHeaders['X-Content-Type-Options'], 'nosniff');
    assert.equal(legacySvgHeaders['Content-Security-Policy'], "default-src 'none'; sandbox");

    const pdfInlineHeaders = resolveFileDownloadHeaders({
      filename: 'SOP.pdf',
      mimeType: 'application/pdf',
      forceDownload: false,
    });
    assert.equal(pdfInlineHeaders['Content-Type'], 'application/pdf');
    assert.ok(pdfInlineHeaders['Content-Disposition'].startsWith('inline;'));
    assert.equal(pdfInlineHeaders['Content-Security-Policy'], "default-src 'none'; sandbox");
  });
});
