Pull request #{{pr}} in {{repo}} has moved: the author pushed, or someone replied
in a thread. HEAD is now {{head_sha}}. You last looked at {last_head}.

The whole change is still `git diff origin/{{base_ref}}...HEAD`. When
{last_head} is still in the history, `git diff {last_head}..HEAD` shows what
changed since.

Does what you told your colleague still hold? Once you know, read "Reviewing
again" in {{kata}}/does-it-work.md, and answer with a whole new record.

{{environment}}
