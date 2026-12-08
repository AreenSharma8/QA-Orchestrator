"""Browser Use lane for the QA Orchestrator (WICE: open-ended goals on unfamiliar pages).

Reads one JSON task on stdin, runs it with Browser Use, writes one JSON result on stdout. Called by
packages/runner/src/explore/lane.ts; never run with input from anyone else.

Task:   {"goal": str, "start_url": str, "allowed_domains": [str], "max_steps": int, "timeout_s": int,
         "model": str, "base_url": str, "reasoning_effort": str|null, "executable_path": str|null,
         "sensitive_data": {name: value}|null}
Result: {"ok": bool, "success": bool|null, "done": bool, "result": str|null, "steps": int, "urls": [str],
         "errors": [str], "seconds": float, "error": str|null}

Guardrails: the browser may only open the allowed domains (the site under test); payment providers are prohibited;
private IP addresses are blocked; the goal text tells the agent never to pay, order, delete or log out. The agent's own
verdict is a *subjective* oracle: the orchestrator labels its findings "suspected" unless a deterministic check
reproduces them. The model key comes from the environment (QA_LLM_API_KEY or OPENCODE_API_KEY), never from stdin.
"""
import asyncio
import json
import os
import sys
import time

# No telemetry or update checks from this process (the run's data stays here).
os.environ["ANONYMIZED_TELEMETRY"] = "false"
os.environ["BROWSER_USE_NO_UPDATE_CHECK"] = "1"

RULES = (
    "You are testing this website for quality assurance, on a test account. Rules you must follow: never pay, never "
    "enter card or bank details, never place an order, never delete anything, never log out, never leave the site. "
    "Use only the test data given. If the goal cannot be reached, say exactly what blocked you (the message on screen, "
    "the field, the button). Finish with a short factual report: what you did, what you saw, and whether the goal was "
    "reached."
)
PAYMENT_HOSTS = ["*.razorpay.com", "*.stripe.com", "*.paypal.com", "*.paytm.com", "*.phonepe.com", "*.cashfree.com", "*.payu.in"]


async def run(task: dict) -> dict:
    from browser_use import Agent, Browser, ChatOpenAI

    key = os.environ.get("QA_LLM_API_KEY") or os.environ.get("OPENCODE_API_KEY")
    headers = {"user-agent": "qa-orchestrator/0.1"}
    if "opencode.ai" in (task.get("base_url") or ""):  # OpenCode Go routes by session and refuses requests without one
        headers["x-opencode-session"] = task.get("session") or f"qa-lane-{os.getpid()}-{int(time.time())}"

    class Chat(ChatOpenAI):
        def model_settings(self) -> dict:
            return {**super().model_settings(), "extra_headers": headers}

    llm = Chat(model=task["model"], api_key=key, base_url=task["base_url"], temperature=0,
               reasoning_effort=task.get("reasoning_effort") or None)
    # "chromium" = a local browser (Browser() with no kind is Browser Use's cloud browser, which this lane never uses).
    if task.get("cdp_url"):  # the orchestrator's browser, carrying the run's signed-in session
        browser = Browser(cdp_url=task["cdp_url"], allowed_domains=task["allowed_domains"], prohibited_domains=PAYMENT_HOSTS)
    else:
        browser = Browser("chromium", headless=True, allowed_domains=task["allowed_domains"], prohibited_domains=PAYMENT_HOSTS,
                          executable_path=task.get("executable_path") or None, keep_alive=False)
    goal = f"{RULES}\n\nStart at {task['start_url']}.\n\nGoal: {task['goal']}"
    from pydantic import BaseModel, Field

    class Verdict(BaseModel):  # an explicit verdict: Browser Use 1.0 gives none for a plain-text answer
        reached: bool = Field(description="True only if the goal was fully reached and the expected result was seen.")
        report: str = Field(description="What you did, what you saw, and what blocked you if the goal was not reached.")

    # judge=False: the verdict above is enough, and a second model pass per goal would double the cost.
    agent = Agent(task=goal, llm=llm, browser=browser, sensitive_data=task.get("sensitive_data") or None,
                  output_model_schema=Verdict, judge=False)
    t0 = time.time()
    try:
        h = await agent.run(max_steps=int(task.get("max_steps", 15)), timeout=float(task.get("timeout_s", 240)))
    finally:
        try:
            await browser.stop()  # 1.0: stop() ends the browser it launched; an attached one is closed by the orchestrator
        except Exception:
            pass
    v = h.structured_output
    success = v.reached if isinstance(v, Verdict) else h.is_successful()
    result = v.report if isinstance(v, Verdict) else h.final_result()
    return {"ok": True, "success": success, "done": h.is_done(), "result": result,
            "steps": h.number_of_steps(), "urls": [], "errors": [e for e in h.errors() if e][-10:],
            "seconds": round(time.time() - t0, 1), "error": None}


def main() -> None:
    try:
        task = json.loads(sys.stdin.read())
        out = asyncio.run(run(task))
    except Exception as e:  # reported to the orchestrator, which marks the goal as not reached (never as passed)
        out = {"ok": False, "success": None, "done": False, "result": None, "steps": 0, "urls": [], "errors": [],
               "seconds": 0, "error": f"{type(e).__name__}: {str(e)[:400]}"}
    sys.stdout.write(json.dumps(out))


if __name__ == "__main__":
    main()
