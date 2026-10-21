import { Request } from "express";
import { z } from "zod";

/** The parts of a request a handler validates, each against its own schema. */
type RequestSchemas = {
  body?: z.ZodType;
  params?: z.ZodType;
  query?: z.ZodType;
  headers?: z.ZodType;
};

/**
 * Parses the request parts a handler needs and returns them typed from their
 * schemas, so a handler reads parsed data, never raw `req.body`, `req.query`
 * or `req.params`, and never casts.
 *
 * The parts are checked together, so one bad request lists every bad field
 * with its location (`body.price`, `params.productId`). Unknown keys are
 * stripped, so a caller can't set a field the schema doesn't name. A failure
 * throws a ZodError, which errorMiddleware answers as 400 VALIDATION_FAILED.
 */
export const parseRequest = <S extends RequestSchemas>(req: Request, schemas: S) =>
  z.object(schemas).parse({
    body: req.body ?? {},
    params: req.params,
    query: req.query,
    headers: req.headers,
  });
