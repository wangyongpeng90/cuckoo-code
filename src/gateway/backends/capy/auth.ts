/**
 * [261202-cedcea] Capy 会话令牌。
 *
 * 旧 provider 存的是 Clerk 的 client token，它不是 API 凭据；
 * 必须带 Origin + __client cookie 去 Clerk 换 session JWT，
 * 否则签出来的 token 缺 azp 声明，打 api.capy.ai 一律 401。
 */

export const CLERK_FAPI = 'https://clerk.capy.ai';
export const WEB_ORIGIN = 'https://capy.ai';

export interface StoredCredential {
  userId: string | null;
  sessionId: string;
  clientToken: string;
}

export type FetchLike = (url: string, init: any) => Promise<any>;

export async function mintSessionToken(cred: StoredCredential, fetchImpl: FetchLike = fetch as any): Promise<string> {
  const url = CLERK_FAPI + '/v1/client/sessions/' + encodeURIComponent(cred.sessionId) + '/tokens';
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Cookie: '__client=' + cred.clientToken,
      Origin: WEB_ORIGIN,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: '{}',
  });
  if (!res.ok) throw new Error('Clerk 换 token 失败: HTTP ' + res.status + ' ' + String(await res.text()).slice(0, 200));
  const body = await res.json();
  const jwt = body?.jwt ?? body?.token;
  if (typeof jwt !== 'string' || jwt.length === 0) throw new Error('Clerk 没有返回 jwt');
  return jwt;
}
