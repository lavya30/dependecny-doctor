"""Dependency Doctor analysis API. Run with python -m backend.main."""

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from backend.config import Settings
from backend.routes import agent, github, health, local
from backend.utils.exceptions import register_handlers


def create_app(settings: Settings | None = None) -> FastAPI:
    cfg = settings or Settings()
    application = FastAPI(
        title=f"{cfg.APP_NAME} Analysis API",
        version="1.0.0",
        docs_url="/docs" if cfg.ENABLE_DOCS else None,
        redoc_url="/redoc" if cfg.ENABLE_DOCS else None,
    )
    application.state.settings = cfg
    allowed_origins = cfg.get_cors_allowed_origins()
    if allowed_origins:
        application.add_middleware(
            CORSMiddleware,
            allow_origins=allowed_origins,
            allow_credentials=False,
            allow_methods=["GET", "POST", "OPTIONS"],
            allow_headers=["Authorization", "Content-Type"],
        )
    register_handlers(application)
    application.include_router(health.router)
    application.include_router(local.router)
    application.include_router(github.router)
    application.include_router(agent.router)
    return application


app = create_app()


if __name__ == "__main__":
    import uvicorn

    settings = app.state.settings
    uvicorn.run(
        "backend.main:app",
        host=settings.BACKEND_HOST,
        port=settings.BACKEND_PORT,
        reload=settings.APP_ENV.lower() != "production",
    )
