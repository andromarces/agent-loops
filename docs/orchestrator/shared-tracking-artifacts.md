# Shared tracking artifacts

Part of the [orchestrator instructions](../orchestrator-instructions.md). Read this before you dispatch several runs in one repository, before concurrent runs can edit one issue body, and when a run can create a shared tracking issue or take a sequential identifier such as an ADR number, and put its read-write-read rule in each worker prompt.

- Before dispatch, name every shared tracking artifact that a run can create, such
  as the issues that the repository rules treat as one per target.
- Assign the creation of each artifact to one run. Tell the other runs to add to
  it only after it exists, and never to create it.
- An artifact that already exists needs no assignment. Name it in each worker
  prompt, so no run creates another.

## Concurrent edits of one issue body

- When two workers of concurrent runs can edit the same issue body, tell each worker to read the body right before the write. Read it straight to a file with stderr discarded.
- In bash or sh, read the body with `gh issue view <n> --json body --template "{{.body}}" > <file> 2>/dev/null`.
- In cmd, read it with `gh issue view <n> --json body --template {{.body}} > <file> 2>nul`.
- In PowerShell, run the cmd read through `cmd /c "gh issue view <n> --json body --template {{.body}} > <file> 2>nul"`.
- Use `gh pr view <pr>` in place of `gh issue view <n>` for a pull request.
- The worker changes only the target lines, then writes the body from that file with `gh issue edit <n> --body-file <file>`.
- Before the write, the worker compares the first read with the edited file, line endings included. It keeps the first read as `<first file>`. It runs `node -e "const fs=require('fs');const [a,b]=process.argv.slice(1);const lines=(s)=>{const v=s.split(/(?<=\n)/);if(v[v.length-1]==='')v.pop();return v};const x=lines(fs.readFileSync(a,'latin1'));const y=lines(fs.readFileSync(b,'latin1'));let i=0;while(i<x.length&&i<y.length&&x[i]===y[i])i++;let j=0;while(j<x.length-i&&j<y.length-i&&x[x.length-1-j]===y[y.length-1-j])j++;const xm=x.slice(i,x.length-j);const ym=y.slice(i,y.length-j);if(xm.length>0||ym.length>0){for(const l of xm)console.log('-'+JSON.stringify(l));for(const l of ym)console.log('+'+JSON.stringify(l));process.exitCode=1}" <first file> <file>`. A carriage return in the output shows as `\r`, and the script exits 0 only when the files are equal. It checks that only the target lines differ before the write.
- The worker reads the body again to a second file the same way.
- The worker compares the byte count of the second file with the first before it reports success. Count bytes with `wc -c < <file>`, `for %I in (<file>) do @echo %~zI` in cmd, or `(Get-Item <file>).Length` in PowerShell.
- The worker restores any item that the read before the write held and the read after it lacks.
- State the limit in each worker prompt: this narrows the race and does not remove it.
  A third write that lands between the two reads stays unseen.
  Assign the body edit to one run when a loss must not happen.

## Sequential identifiers

- Before dispatch, name every sequentially numbered artifact that more than one run can create, such as an ADR or a migration. A changelog release version counts as a sequential identifier too. So is any other next-number heading that a repository rule asks for.
- Reserve a distinct number for each run in its worker prompt. Tell the worker to use that number and no other.
- When a concurrent run's task can add a changelog entry, reserve the version in each worker prompt. As an alternative, tell each worker which existing unreleased heading to add to.
- When a run needs one that was not foreseen, the parent assigns the number before the worker creates the file. Otherwise the worker reports the number that it took, and the parent checks it against the other active runs before the reviewer turn.
- Two branches that each add an index row, for example in `adr/README.md`, still conflict at merge. Name that pair in the finish summary under `open`.
