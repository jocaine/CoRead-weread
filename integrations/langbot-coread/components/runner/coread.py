import asyncio
import json
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from langbot_plugin.api.definition.components.runner import Runner, RunnerContext
from langbot_plugin.api.entities.builtin.platform.events import MessageReceivedEvent
from langbot_plugin.api.entities.builtin.platform.message import Plain


def _request_json(url, method="GET", payload=None):
    data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    request = Request(
        url,
        data=data,
        method=method,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
    )
    try:
        with urlopen(request, timeout=10) as response:
            return json.loads(response.read().decode("utf-8"))
    except HTTPError as error:
        raise RuntimeError(f"CoRead 返回 HTTP {error.code}") from error
    except (URLError, TimeoutError, json.JSONDecodeError) as error:
        raise RuntimeError("无法连接 CoRead 本机服务") from error


class CoRead(Runner):
    async def initialize(self):
        await super().initialize()

        @self.handler(MessageReceivedEvent)
        async def on_message(ctx: RunnerContext):
            text = "".join(
                item.text for item in ctx.platform_event.message_chain if isinstance(item, Plain)
            ).strip()
            if not text:
                return

            base_url = str(ctx.config.get("coread_url", "http://127.0.0.1:7239")).rstrip("/")
            try:
                queued = await asyncio.to_thread(
                    _request_json,
                    f"{base_url}/chat",
                    "POST",
                    {"content": text},
                )
                question_id = int(queued["id"])
                wait_seconds = max(30, min(1800, int(ctx.config.get("wait_seconds", 300))))
                deadline = time.monotonic() + wait_seconds

                while time.monotonic() < deadline:
                    result = await asyncio.to_thread(
                        _request_json,
                        f"{base_url}/bridge/result?{urlencode({'id': question_id})}",
                    )
                    if result.get("done"):
                        reply = result.get("reply") or {}
                        content = str(reply.get("content") or "").strip()
                        if reply.get("status") == "ok" and content:
                            await ctx.reply(content)
                        else:
                            await ctx.reply(content or "CoRead 这次没能完成回答，请稍后重试。")
                        return
                    await asyncio.sleep(0.8)

                await ctx.reply("CoRead 还在处理这条消息，等待超时了。请稍后再发一次。")
            except Exception as error:
                await ctx.log(f"CoRead bridge failed: {error}")
                await ctx.reply("暂时无法连接 CoRead，请确认 CoRead 正在本机运行。")
