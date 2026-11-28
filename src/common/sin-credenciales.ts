/** Quita usuario y contraseña de una URL para poder registrarla en logs. */
export function sinCredenciales(url: string): string {
  try {
    const parsed = new URL(url);
    // Contraseña con "/" sin codificar: el parser deja parte de ella en el path.
    if (!parsed.username && !parsed.password && url.includes('@')) {
      return '[url invalida]';
    }
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return '[url invalida]';
  }
}
