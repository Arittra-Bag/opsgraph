"""Local, offline REST reference. This schema does not describe the MCP tool catalog."""

from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel

from opsgraph.api.loopback import loopback_origin

_ASSETS = Path(__file__).with_name("_swagger")
_ASSET_FILES = {
    "swagger-ui-bundle.js": (_ASSETS / "swagger-ui-bundle.js", "text/javascript"),
    "swagger-ui.css": (_ASSETS / "swagger-ui.css", "text/css"),
    "swagger-init.js": (Path(__file__).with_name("swagger-init.js"), "text/javascript"),
}
_HEADERS = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
}


class ApiError(BaseModel):
    detail: str


def install_rest_reference(app: FastAPI) -> None:
    def require_local(request: Request) -> None:
        if not loopback_origin(request):
            raise HTTPException(404)

    @app.get("/openapi.json", include_in_schema=False)
    def schema(request: Request) -> JSONResponse:
        require_local(request)
        return JSONResponse(app.openapi(), headers=_HEADERS)

    @app.get("/docs", include_in_schema=False)
    def docs(request: Request) -> HTMLResponse:
        require_local(request)
        return HTMLResponse(
            """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OpsGraph REST API</title>
  <link rel="icon" href="/assets/static/favicon.svg">
  <link rel="stylesheet" href="/docs/assets/swagger-ui.css">
  <script src="/docs/assets/swagger-ui-bundle.js" defer></script>
  <script src="/docs/assets/swagger-init.js" defer></script>
</head>
<body><main id="swagger-ui"></main></body>
</html>""",
            headers={
                **_HEADERS,
                "Content-Security-Policy": (
                    "default-src 'none'; script-src 'self'; "
                    "style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
                    "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
                ),
            },
        )

    @app.get("/redoc", include_in_schema=False)
    def reference_alias(request: Request) -> RedirectResponse:
        require_local(request)
        return RedirectResponse("/docs", headers=_HEADERS)

    @app.get("/docs/assets/{name}", include_in_schema=False)
    def asset(request: Request, name: str) -> FileResponse:
        require_local(request)
        if name not in _ASSET_FILES:
            raise HTTPException(404)
        path, media_type = _ASSET_FILES[name]
        return FileResponse(path, media_type=media_type, headers=_HEADERS)
