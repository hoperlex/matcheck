/**
 * Путь без строки запроса для журналов. У /api/auth/* в query — code и state
 * единого входа su10: им нечего делать ни в unauthorized_access_log, ни в
 * метриках, ни в журнале запросов.
 */
export function pathForLog(url: string): string {
  return url.startsWith('/api/auth/') ? (url.split('?')[0] ?? url) : url;
}
