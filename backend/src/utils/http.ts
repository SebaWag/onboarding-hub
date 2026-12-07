import { Response } from 'express';

/**
 * Respuesta 500 uniforme para todos los handlers.
 * En produccion nunca expone el mensaje interno del error
 * (stack traces, SQL, rutas del filesystem, etc.).
 */
export const internalError = (res: Response, err: unknown): void => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`❌ [${new Date().toISOString()}] ${message}`);
  res.status(500).json({
    success: false,
    error: process.env.NODE_ENV === 'production' ? 'Internal server error' : message,
  });
};

/**
 * Normaliza un parametro de ruta de Express 5.
 *
 * Express 5 tipa `req.params` como `string | string[]` (un path puede repetir
 * el mismo parametro). En la practica siempre llega un string; si llegara un
 * array nos quedamos con el primer valor en vez de propagar el tipo y romper
 * el tipado en cada llamada.
 */
export const param = (value: string | string[] | undefined): string => {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
};
