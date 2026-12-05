"""Chat API plus a demo storefront page.

Run:  uvicorn server:app --port 8009
Open: http://localhost:8009
"""

from __future__ import annotations

import logging
from collections import OrderedDict
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from assistant.chat import Session, handle_turn
from assistant.config import load_settings
from assistant.shopify import Shopify

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

settings = load_settings()
shop = Shopify(settings)
app = FastAPI(title=f"{settings.store_name} chat assistant")
STATIC = Path(__file__).parent / "static"
MAX_SESSIONS = 500
sessions: OrderedDict[str, Session] = OrderedDict()


class ChatIn(BaseModel):
    session_id: str = ""
    message: str = Field(min_length=1, max_length=1000)


def get_session(session_id: str) -> Session:
    if session_id in sessions:
        sessions.move_to_end(session_id)
        return sessions[session_id]
    s = Session()
    sessions[s.id] = s
    while len(sessions) > MAX_SESSIONS:
        sessions.popitem(last=False)
    return s


@app.post("/api/chat")
def chat(body: ChatIn) -> dict:
    if not body.message.strip():
        raise HTTPException(400, "Empty message")
    session = get_session(body.session_id)
    result = handle_turn(settings, shop, session, body.message)
    return {"session_id": session.id, **result}


@app.get("/api/health")
def health() -> dict:
    return {"ok": True, "store": settings.store_name, "provider": settings.provider}


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC / "index.html")


app.mount("/static", StaticFiles(directory=STATIC), name="static")
