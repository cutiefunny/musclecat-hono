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

async function verifyFirebaseIdToken(env, idToken) {
  const apiKey = env.FIREBASE_API_KEY;
  if (!apiKey) {
    throw new Error('FIREBASE_API_KEY is not configured');
  }

  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    }
  );

  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    const reason = errBody?.error?.message || `HTTP ${res.status}`;
    console.error('[Firebase Token Verify Failed]', { status: res.status, reason, errBody });
    return { error: reason };
  }

  const data = await res.json().catch(() => null);
  const user = data?.users?.[0] || null;
  if (!user?.localId) {
    return { error: 'USER_NOT_FOUND' };
  }

  return {
    uid: user.localId,
    email: user.email || null,
  };
}

// 로그인 사용자만 관리자 업로드/삭제 API 접근 허용
drive.use('/admin/*', async (c, next) => {
  const authHeader = c.req.header('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const idToken = match?.[1]?.trim();

  if (!idToken) {
    return c.json({ error: '로그인이 필요합니다.' }, 401);
  }

  try {
    const result = await verifyFirebaseIdToken(c.env, idToken);
    if (!result || result.error) {
      return c.json(
        { error: '유효하지 않은 로그인 토큰입니다.', detail: result?.error || 'UNKNOWN' },
        401
      );
    }

    c.set('authUser', result);
    await next();
  } catch (err) {
    return c.json({ error: err.message || '인증 처리 중 오류가 발생했습니다.' }, 500);
  }
});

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

// 1. 파일 목록 조회 (GET /api/files) - 로그인 시 본인 private + 전체 public, 비로그인 시 public만
drive.get('/files', async (c) => {
  try {
    const accessToken = await getAccessToken(c.env);
    const folderId = c.env.GOOGLE_DRIVE_FOLDER_ID;

    // 선택적 로그인 확인 (Authorization 헤더가 있으면 본인 private 파일 포함)
    let authUid = '';
    const authHeader = c.req.header('Authorization') || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const idToken = match?.[1]?.trim();
    if (idToken) {
      const verified = await verifyFirebaseIdToken(c.env, idToken).catch(() => null);
      authUid = verified?.uid || verified?.user?.uid || '';
    }

    const query = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
    const fields = encodeURIComponent(
      'nextPageToken, files(id, name, size, mimeType, modifiedTime, appProperties)'
    );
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

    const visibleFiles = allFiles
      .filter((f) => {
        const isPrivate = f.appProperties?.visibility === 'private';
        if (!isPrivate) return true;
        return Boolean(authUid) && f.appProperties?.ownerUid === authUid;
      })
      .map((f) => ({
        ...f,
        visibility: f.appProperties?.visibility === 'private' ? 'private' : 'public',
        ownerUid: f.appProperties?.ownerUid || '',
      }));

    const aboutRes = await aboutPromise;
    let storageQuota = null;
    if (aboutRes && aboutRes.ok) {
      const aboutData = await aboutRes.json().catch(() => null);
      storageQuota = aboutData?.storageQuota || null;
    }

    return c.json({ files: visibleFiles, storageQuota });
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

// 2. Resumable Upload 세션 URL 발급 (POST /api/admin/upload-init)
drive.post('/admin/upload-init', async (c) => {
  try {
    const { fileName, mimeType, origin, visibility } = await c.req.json();
    if (!fileName) {
      return c.json({ error: 'fileName이 필요합니다.' }, 400);
    }

    const authUser = c.get('authUser');
    const ownerUid = authUser?.uid || authUser?.user?.uid || '';
    const ownerEmail = authUser?.email || authUser?.user?.email || '';
    const normalizedVisibility = visibility === 'public' ? 'public' : 'private';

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
          appProperties: {
            visibility: normalizedVisibility,
            ownerUid,
            ownerEmail,
          },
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

// 6. 월드컵 통계 조회/기록 (.__wc_stats.json)
const STATS_FILENAME = '.__wc_stats.json';

async function findStatsFileId(accessToken, folderId) {
  const q = encodeURIComponent(
    `'${folderId}' in parents and name = '${STATS_FILENAME}' and trashed = false`
  );
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=1`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok) return null;
  const data = await res.json();
  return data.files?.[0]?.id || null;
}

async function readStats(accessToken, fileId) {
  if (!fileId) return {};
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok) return {};
  return await res.json().catch(() => ({}));
}

async function writeStats(accessToken, folderId, existingFileId, statsObj) {
  const body = JSON.stringify(statsObj);
  if (existingFileId) {
    await fetch(
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingFileId)}?uploadType=media`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body,
      }
    );
    return existingFileId;
  }

  const boundary = 'wc_stats_boundary';
  const metadata = JSON.stringify({
    name: STATS_FILENAME,
    parents: [folderId],
    mimeType: 'application/json',
  });
  const multipart =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n` +
    `--${boundary}--`;

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: multipart,
    }
  );
  if (!res.ok) return null;
  const created = await res.json().catch(() => null);
  return created?.id || null;
}

function getTop3(stats) {
  return Object.entries(stats)
    .map(([id, v]) => ({
      id,
      picks: Number(v?.picks) || 0,
      wins: Number(v?.wins) || 0,
      title: v?.title || '',
    }))
    .filter((item) => item.picks > 0)
    .sort((a, b) => b.picks - a.picks || b.wins - a.wins)
    .slice(0, 3);
}

drive.get('/worldcup-stats', async (c) => {
  try {
    const accessToken = await getAccessToken(c.env);
    const folderId = c.env.GOOGLE_DRIVE_FOLDER_ID;
    const fileId = await findStatsFileId(accessToken, folderId);
    const stats = await readStats(accessToken, fileId);
    return c.json({ top3: getTop3(stats), stats });
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

drive.post('/worldcup-stats', async (c) => {
  try {
    const { picks = {}, winnerId = '', titles = {} } = await c.req.json();
    const accessToken = await getAccessToken(c.env);
    const folderId = c.env.GOOGLE_DRIVE_FOLDER_ID;
    const fileId = await findStatsFileId(accessToken, folderId);
    const stats = await readStats(accessToken, fileId);

    for (const [id, count] of Object.entries(picks)) {
      const add = Number(count) || 0;
      if (!id || add <= 0) continue;
      const cur = stats[id] || { picks: 0, wins: 0, title: '' };
      cur.picks = (Number(cur.picks) || 0) + add;
      if (titles[id]) cur.title = titles[id];
      stats[id] = cur;
    }

    if (winnerId) {
      const cur = stats[winnerId] || { picks: 0, wins: 0, title: '' };
      cur.wins = (Number(cur.wins) || 0) + 1;
      if (titles[winnerId]) cur.title = titles[winnerId];
      stats[winnerId] = cur;
    }

    await writeStats(accessToken, folderId, fileId, stats);
    return c.json({ top3: getTop3(stats) });
  } catch (err) {
    return c.json({ error: err.message }, 500);
  }
});

export default drive;