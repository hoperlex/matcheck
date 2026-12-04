import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from threadpoolctl import threadpool_limits

from .model import classify_rows, load_artifact
from .schema import Item, Request, Response


def create_app(model_path: Path | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        path = model_path or Path(os.environ.get("SORTER_MODEL_PATH", "artifacts/model.joblib"))
        with threadpool_limits(limits=1):
            app.state.artifact, app.state.model = load_artifact(path)
            yield

    app = FastAPI(title="MatCheck Material Sorter", lifespan=lifespan)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(_request, _error):
        return JSONResponse(status_code=422, content={"detail": "invalid_request"})

    @app.get("/healthz")
    def health():
        return {"status": "ok"}

    @app.get("/readyz")
    def readiness():
        artifact = app.state.artifact
        return {
            "status": "ready",
            "directoryVersion": artifact.directory_version,
            "model": app.state.model.model_dump(),
            "threshold": artifact.calibration.threshold,
            "missingActiveSubclasses": sorted(artifact.parents.keys() - set(artifact.classifier.codes)),
        }

    @app.post("/v1/classify", response_model=Response, responses={409: {"model": Response}})
    def classify(request: Request):
        artifact = app.state.artifact
        envelope = Response(requestId=request.requestId, directoryVersion=request.directoryVersion,
                            model=app.state.model, items=[])
        if request.directoryVersion != artifact.directory_version:
            envelope.items = [Item(rowKey=row.rowKey, status="error", reason="model_error") for row in request.rows]
            return JSONResponse(status_code=409, content=envelope.model_dump())
        envelope.items = classify_rows(artifact, request.rows)
        return envelope

    return app


app = create_app()
