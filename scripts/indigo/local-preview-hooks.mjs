const root = new URL('../../', import.meta.url).href;

/** Match the application's ESNext TypeScript configuration for Node CLI verification only. */
export async function resolve(specifier, context, next) {
  const result = await next(specifier, context);
  if (
    result.url.startsWith(root) &&
    !result.url.includes('/node_modules/') &&
    /\.tsx?(?:\?|$)/.test(result.url)
  )
    return { ...result, format: 'module-typescript' };
  return result;
}
