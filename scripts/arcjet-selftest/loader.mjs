/** Resolve hook: swap the real Arcjet client for the scripted fake. */
export async function resolve(specifier, context, next) {
  if (specifier === '#config/arjet.js') {
    return {
      url: new URL('./fake-arcjet.mjs', import.meta.url).href,
      shortCircuit: true,
      format: 'module',
    };
  }
  return next(specifier, context);
}
