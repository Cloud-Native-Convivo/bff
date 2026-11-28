import { sinCredenciales } from './sin-credenciales';

describe('sinCredenciales', () => {
  it.each([
    ['amqp://bff:s3cr3t@rabbit:5672', 'amqp://rabbit:5672'],
    ['amqps://bff:s3cr3t@rabbit:5671/convivo', 'amqps://rabbit:5671/convivo'],
    ['amqp://bff:s3cr3t@rabbit:5672/%2F', 'amqp://rabbit:5672/%2F'],
    ['amqp://bff:p%40ss%2Fw%3Ard@rabbit:5672/vh', 'amqp://rabbit:5672/vh'],
    ['amqp://bff:p@ss@rabbit:5672', 'amqp://rabbit:5672'],
    ['amqp://solo-usuario@rabbit:5672', 'amqp://rabbit:5672'],
  ])('quita usuario y contraseña de %p', (entrada, esperado) => {
    const salida = sinCredenciales(entrada);
    expect(salida).toBe(esperado);
    expect(salida).not.toMatch(/s3cr3t|p%40ss|p@ss|bff|solo-usuario/);
  });

  it.each(['amqp://localhost:5672', 'amqps://rabbit:5671/vh'])(
    'deja intacta una URL sin credenciales: %p',
    (url) => {
      expect(sinCredenciales(url)).toBe(url);
    },
  );

  it.each(['', 'no es una url', 'amqp://bff:pa/ss@rabbit:5672'])(
    'devuelve [url invalida] para %p sin filtrar la contraseña',
    (entrada) => {
      expect(sinCredenciales(entrada)).toBe('[url invalida]');
    },
  );
});
