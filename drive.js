import { Hono } from 'hono';
import { cors } from 'hono/cors';

const drive = new Hono();

// CORS 설정
drive.use(
  '/*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
  })
);

// TODO: 추후 권한 설정 도입 시 인증 미들웨어 복구/교체
// drive.use('/admin/*', async (c, next) => {
//   const authHeader = c.req.header('Authorization');
//   const expected = `Bearer ${c.env.ADMIN_PASSWORD}`;
//
//   if (!authHeader || authHeader !== expected) {
//     return c.json({ error: '관리자 비밀번호가 올바르지 않습니다.' }, 401);
//   }
//   await next();
// });

// Refresh Token으로 단기 Access Token 발급
async function getAccessToken(env) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google OAuth 토큰 갱신 실패: ${errText}`);
  }

  const data = await res.json();
  return data.access_token;
}

// 1. 공개 파일 목록 조회 (GET /api/files)
drive.get('/files', async (c) => {
  try {
    const accessToken = await getAccessToken(c.env);
    const folderId = c.env.GOOGLE_DRIVE_FOLDER_ID;

    const query = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
    const fields = encodeURIComponent('nextPageToken, files(id, name, size, mimeType, modifiedTime)');
    const baseUrl = `https://www.googleapis.com/drive/v3/files?q=${query}&fields=${fields}&orderBy=modifiedTime%20desc&pageSize=1000`;

    const aboutPromise = fetch('https://www.googleapis.com/drive/v3/about?fields=storageQuota', {
      headers: { Authorization: `Bearer ${accessToken}` },
    }).catch(() => null);

    const allFiles = [];
    let pageToken = '';
    do {
      const url = pageToken
        ? `${baseUrl}&pageToken=${encodeURIComponent(pageToken)}`
        : baseUrl;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (!res.ok) {
        const errText = await res.text();
        return c.json({ error: `드라이브 목록 조회 실패: ${errText}` }, res.status);
      }

      const data = await res.json();
      if (Array.isArray(data.files)) {
        allFiles.push(...data.files);
      }
      pageToken = data.nextPageToken || '';
    } while (pageToken);

    const aboutRes = await aboutPromise;
    let storageQuota = null;
    if (aboutRes && aboutRes.ok) {
      const aboutData = await aboutRes.json().catch(() => null);
      storageQuota = aboutData?.storageQuota || null;
    }

    return c.json({ files: allFiles, storageQuota });
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

// 2. Resumable Upload 세션 URL 발급 (POST /api/admin/upload-init)
drive.post('/admin/upload-init', async (c) => {
  try {
    const { fileName, mimeType, origin } = await c.req.json();
    if (!fileName) {
      return c.json({ error: 'fileName이 필요합니다.' }, 400);
    }

    const accessToken = await getAccessToken(c.env);
    const folderId = c.env.GOOGLE_DRIVE_FOLDER_ID;

    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType || 'application/octet-stream',
    };

    if (origin) {
      headers['Origin'] = origin;
    }

    const res = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: fileName,
          parents: [folderId],
        }),
      }
    );

    if (!res.ok) {
      const errText = await res.text();
      return c.json({ error: `업로드 세션 생성 실패: ${errText}` }, res.status);
    }

    const uploadUrl = res.headers.get('Location');
    if (!uploadUrl) {
      return c.json({ error: '업로드 URL(Location)을 받지 못했습니다.' }, 500);
    }

    return c.json({ uploadUrl });
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

// 3. 공개 읽기 권한 부여 (POST /api/admin/publish)
drive.post('/admin/publish', async (c) => {
  try {
    const { fileId } = await c.req.json();
    if (!fileId) {
      return c.json({ error: 'fileId가 필요합니다.' }, 400);
    }

    const accessToken = await getAccessToken(c.env);

    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}/permissions`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          role: 'reader',
          type: 'anyone',
        }),
      }
    );

    if (!res.ok) {
      const errText = await res.text();
      return c.json({ error: `공개 권한 설정 실패: ${errText}` }, res.status);
    }

    return c.json({ success: true, fileId });
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

// 4. 파일 영구 삭제 (DELETE /api/admin/files/:id)
drive.delete('/admin/files/:id', async (c) => {
  try {
    const fileId = c.req.param('id');
    const accessToken = await getAccessToken(c.env);

    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!res.ok) {
      const errText = await res.text();
      return c.json({ error: `파일 삭제 실패: ${errText}` }, res.status);
    }

    return c.json({ success: true, fileId });
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

// 5. 커스텀 월드컵 JSON 조회 (GET /api/worldcup/:id)
drive.get('/worldcup/:id', async (c) => {
  try {
    const fileId = c.req.param('id');
    const accessToken = await getAccessToken(c.env);

    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );

    if (!res.ok) {
      return c.json({ error: '월드컵 데이터를 찾을 수 없습니다.' }, res.status);
    }

    const data = await res.json();
    return c.json(data);
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

export default drive;