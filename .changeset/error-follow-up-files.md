---
'meocord': patch
---

An error answering a click on a private message, sent as a message of its own (a private reply, a follow-up, or the deferral MeoCord makes for a presenter that draws it asynchronously), now keeps its view's files. MeoCord checked them against that message's uploads: a file named like one of them, or one that took the count past Discord's 10 with them, was dropped with a warning, although a new message holds no uploads. An error added to the message itself is checked as before, and its warning is now logged only when the error is added there.
