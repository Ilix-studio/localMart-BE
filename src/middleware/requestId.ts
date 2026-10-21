import { randomUUID } from "node:crypto";
import { NextFunction, Request, Response } from "express";

/** What a forwarded id may look like. Anything else is replaced. */
const SAFE_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Tags every request with an id, sent back as X-Request-Id and carried in
 * error replies and logs, so a client's report can be matched to a log line.
 *
 * A well-formed X-Request-Id from the gateway is kept, so one id follows the
 * request across services; a malformed one is replaced, so a caller can't
 * write arbitrary text into the logs.
 */
export const requestId = (req: Request, res: Response, next: NextFunction): void => {
  const incoming = req.get("x-request-id");
  const id = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.locals.requestId = id;
  res.setHeader("X-Request-Id", id);
  next();
};
