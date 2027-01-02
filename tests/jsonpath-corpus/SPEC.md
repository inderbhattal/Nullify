# `src/shared/jsonpath.js`: what the module does

This is the contract of `src/shared/jsonpath.js`. It describes behaviour: what goes in and what comes out. How the module gets there is no part of it, and a change to the module that keeps to this text and to the recorded cases changes nothing a caller can meet. The examples are facts and can be relied on. The recorded cases beside this file (`cases/`, replayed by `jsonpath.corpus.test.mjs`) are the same facts in bulk. The text and the recorded cases must not disagree: a change of behaviour changes both, together, and where the two are found to disagree one of them is wrong and is put right before anything is built on either.

The module is a small path language over JSON-like documents: a dialect of JSONPath in which filter lists write "find these places in a document and remove them, or write this value there".

The path language is uBlock Origin's, so that rules written for uBlock Origin mean here what they mean there. The surface (the functions, what they return, the error codes, the limits, the refusal of three dangerous keys) is this project's own.

## 1. Where it runs, and what that demands

- It is bundled into scriptlets that run inside web pages, on documents the page made. The document is hostile input: it can be huge, deeply nested, cyclic, carry getters that throw, or carry members named `__proto__`.
- The expression comes from a filter list. It is trusted more than the page, but it can be malformed.
- **Nothing in this module may throw**, whatever it is given. A malformed expression is reported by an error code. A document that throws when read or written is reported by an error code.
- It touches nothing outside what it is handed: no DOM, no globals to write, no network. It reads the clock in one place (section 8.1).
- It must never let an expression or a document reach an object's prototype. Section 10 says what that means at every point.
- Nothing a page puts on `Object.prototype` or `Array.prototype`, accessors named by array indices included, is run on the module's own bookkeeping or changes a result. There is one exception, and the document makes it, not the module: where a member the module goes to read or write is not there (section 11, "What is not counted").
- Its cost must be bounded. Section 11 gives the limits.

## 2. The public surface

Three exports, and nothing else is relied on.

### 2.1 `compile(expr, options?)`

Returns a frozen object, always. It never throws.

`options` may be left out. Anything that is not an object in its place, `null` included, means no options. All of it is optional:

| name | meaning | default |
|---|---|---|
| `v2` | `true` selects v2 mode, exactly as a `v2:` prefix on the expression does (section 6) | off |
| `mergeMode` | `'deep'` makes `+=` merge deeply (section 8.2); anything else is shallow | shallow |
| `allowCall` | `false` refuses the `call` action at compile time; anything else allows it | allowed |
| `limits` | an object overriding any of the limits of section 11 for this expression | `JSONPATH_LIMITS` |

The returned object has exactly these members:

| member | |
|---|---|
| `ok` | `true` when the expression was accepted |
| `error` | `null`, or one of the error codes of section 12 |
| `expr` | the expression exactly as given (the `v2:` prefix included); `''` when what was given is not a string |
| `action` | `'remove'`, `'assign'`, `'merge'`, `'replace'` or `'call'`; `null` when refused |
| `hasAction` | `false` for `'remove'` and for a refused expression, `true` otherwise |
| `matches(doc)` | `true` when the expression selects at least one location in `doc` |
| `evaluate(doc)` | the selected locations, in order, each as an array of member names (strings) and array indices (numbers) from the root; the root itself is `[]` |
| `apply(doc)` | carries the action out on `doc`, in place, and reports (section 9) |

- `matches` and `evaluate` never change the document. `evaluate` returns a new array of new arrays on every call.
- A compiled object keeps no state that a caller can see between calls. It can be used on any number of documents, in any order, and a call that failed (over a limit, on a throwing document) does not affect the next.
- A refused expression still returns the full object: `matches` answers `false`, `evaluate` answers `[]`, and `apply(doc)` answers `{ ok: false, changed: false, count: 0, root: doc, error: <the same code> }` and leaves the document alone.

`apply(doc)` returns a plain object with exactly `ok`, `changed`, `count`, `root`, `error`:

| member | |
|---|---|
| `ok` | the action ran to its end |
| `changed` | at least one location was written or removed |
| `count` | how many locations were written or removed |
| `root` | the document after the action. Usually the same object that was passed in. When the action replaced the root it is the new value; when the action removed the root it is `null`. Callers must use it. |
| `error` | `null`, `'budget-exceeded'` or `'apply-failed'`, or the compile error of a refused expression |

### 2.2 `isProtoPollutionKey(key)`

`true` for exactly the three strings `'__proto__'`, `'constructor'`, `'prototype'`; `false` for anything else, whatever its type. These are "the forbidden keys" below.

### 2.3 `JSONPATH_LIMITS`

A frozen object: `maxExprLength: 4096`, `maxSteps: 128`, `maxFilterDepth: 16`, `maxRegexLength: 256`, `maxDepth: 256`, `maxNodes: 250000`, `maxResults: 10000`.

## 3. Words used below

- **Document**: the value handed to `matches`, `evaluate`, `apply`. Normally what `JSON.parse` returns, or a structured clone of a page object. It may be anything.
- **Container**: an array, or any other non-null value whose `typeof` is `'object'`. Strings, numbers, booleans, `null`, `undefined` and functions are not containers and have no members.
- **Member** of an array: its elements, by index. **Member** of any other container: its own enumerable string-named properties, in the order `Object.keys` gives them, *minus the three forbidden keys*, which are never members.
- **A member exists** when the container has it as an own property. A member that holds `undefined` exists. What a container only inherits (`toString`, an array's `map`) does not.
- **Location**: a place in the document, named by the member names and indices that lead to it from the root.
- **Selector**: one piece of a path. It takes the list of locations selected so far and gives a new list. A path is selectors applied left to right, starting from the list that holds only the root.

## 4. The path language: selecting

An expression is: an optional `v2:` prefix, then a path, then an optional action (section 8). The path may be empty; it then selects the root (`=1` replaces the whole document with `1`; `+={"a":1}` merges into it). An expression with neither a path nor an action, which is to say one that is empty or nothing but spaces once the prefix is taken off, is refused (`empty-expression`).

A space (U+0020) may stand between selectors, around the items and commas of a bracketed list, around a comparison operator, and between the path and the action. Nothing else about white space is promised.

### 4.1 Where a path starts

- `$` at the very start names the root. It may be left out: `.a` and `$.a` are the same.
- Inside a filter (section 5), a path starts at the filter's current location. `@` names it and may be left out: `[?.a]` and `[?@.a]` are the same. `$` inside a filter still names the root of the document.
- A path cannot start with `@` outside a filter: `parse-failed`.

### 4.2 Child selectors

Each selects, for every location in the incoming list, some of that location's members. A location that is not a container gives nothing.

| form | selects |
|---|---|
| `.name` | the member called `name`, if it exists. A bare name is an ASCII letter or `_` followed by ASCII letters, digits or `_`. |
| `["name"]`, `['name']` | the same, for any name. Inside the quotes, a backslash before the enclosing quote character gives that character; every other backslash stays as written, so no other escape exists and a name cannot end in a backslash. A quoted name is always a name: `["*"]` is the member called `*`. |
| `[name]` | the same as `.name`. Not in v2. |
| `[3]` | on an array, the element at that index, if it exists. On anything else, nothing. |
| `[-1]` | on an array, counted from the end: `-1` is the last element. |
| `.*`, `[*]` | every member: array elements in index order, object members in their order. |
| `[]` | every element of an array; nothing on other containers. |
| `{}` | every member of a container that is not an array; nothing on arrays. |
| `[-]`, `{-}` | as `[]` and `{}`, and they mark the selected member as the thing to remove (section 9.2). |
| `./regex/` | every member of an object whose name the regular expression matches. In the pattern a backslash takes the next character with it, whatever that character is, and the pattern runs to the first `/` that no backslash has taken. So `\/` is a slash inside the pattern, and in `\\/` the two backslashes are one backslash of the pattern and the `/` ends it. Every pair but `\/` goes into the regular expression as it is written. No flags. Also `[/regex/]`, not in v2. |
| `[a, b, …]` | a list of quoted names, indices, and (not in v2) bare names or `/regex/`. Each item selects as it would alone; the results follow one another in the order the items are written, repeats included. |

A name that is one of the three forbidden keys is refused when the expression is compiled (`proto-key`), in every one of these forms.

After a single `.` only a bare name, `*` or `/regex/` may follow: `.[0]`, `.["a"]`, `.{}`, `.[?…]` are refused. Bracketed and braced forms are written straight after the previous selector (`.a[0]`, `.a{}`) or after `..`.

`[]`, `{}`, `[-]`, `{-}` are this module's additions; uBlock Origin refuses them in this language.

### 4.3 Descendant selectors

`..` in front of a selector applies it not only at each incoming location but at every container below it as well. Everything that can follow is what section 4.2 lists: `..name`, `..*`, `..[0]`, `..["a","b"]`, `../regex/`, `..[]`, `..{}`, `..[-]`, and the filter `..[?…]` (section 5.3).

Order: for each incoming location, first what the selector selects at that location itself, then at each container below it, a container before the containers inside it, siblings in member order.

```
{ "a": { "b": 1, "c": [10, 20], "d": { "e": "x" } }, "list": ["p"] }

..*   →  [a] [list]   [a,b] [a,c] [a,d]   [a,c,0] [a,c,1]   [a,d,e]   [list,0]
..[0] →  [a,c,0] [list,0]
```

- The same object reached by two different paths is searched under both.
- A cyclic document ends the search: a container that is its own ancestor is not entered again. (What exactly is reported about a cyclic document is left open; see section 13.)
- One search can set out inside another. What follows a `..` selector in a path is evaluated for each location that search selects, and the inner path of a filter for each location the filter judges; either can hold a `..` of its own. While a search is under way, the containers on its way to the location it has come to (the one it has selected or, where a filter follows the `..` directly, the candidate it is judging) are **closed** to every search that sets out inside it. They are: the container the search set out from, each container it went through below that, and the one that holds the location. A search that sets out inside goes into none of them: it selects nothing from a closed container and does not look at its members. Four things go with this.
  - Such a search may set out *at* a closed container: the value at the location can be one, and so can what a plain step from there leads to. That container is then searched as any starting point is, and the others stay closed.
  - A search that has ended closes nothing. Whatever is evaluated after it goes into the containers it set out from and went through as into any others, however deeply the document is nested.
  - An inner path that starts from the root, or that a count condition sends back to the root, sets out with nothing closed (section 5).
  - Closing is between searches only. A plain step (`.name`, `[0]`, `.*`, a filter) goes to what it names, closed or not. And a search with no search under way around it is kept out of nothing but its own ancestors: the inner search of a filter, in a path with no `..` before the filter, goes back up through a pointer where the document has one.

  None of this can show on a document that does not lead back into itself: there, nothing below a location leads to a container on the way to it.

```
A feed of three tiles. Every tile leads back to the feed, and tile 1 has an ad slot:

    feed    =  { "items": [ tile 0, tile 1, tile 2 ] }
    tile i  =  { "richItemRenderer": { "content": { "parent": feed, "id": i } } }        in tile 1, "content" also holds "adSlotRenderer": {}

$..richItemRenderer[?@..adSlotRenderer]         →  [items,1,richItemRenderer]
        (under tiles 0 and 2 the inner search comes to `parent`. That is the feed, which the search around the filter set out from: closed)
..richItemRenderer..adSlotRenderer              →  [items,1,richItemRenderer,content,adSlotRenderer]     (the same, with a second `..` where the filter was)
..parent[?..adSlotRenderer]                     →  nothing
        (each `parent` is the feed. The inner search may set out there, but `items` stays closed to it, and the feed holds nothing else)
..richItemRenderer[?$..adSlotRenderer]          →  all three     (the inner path starts from the root: nothing is closed to it)
.items[*].richItemRenderer[?..adSlotRenderer]   →  all three     (no search is under way around the filter: each inner search goes up through `parent` and finds the ad slot of tile 1)
```

```
The container a location was selected in is closed like the ones above it:

    { "next": { "next": { "k": 2, "list": [ A ] }, "k": 1 }, "k": 0 }        A is the object two levels above the list, the one with "k": 1

..list[*]..k     →  [next,next,list,0,k]
        (the second search sets out at A and selects A's `k`. A's `next` is the object `list` was selected in: closed, so that object's `k` is not selected through A)
```

```
A search that has ended closes nothing, at any depth. Forty `next` members one inside the other, the last of them holding { "leaf": 1 }:

..[?..leaf]      →  all forty `next` locations      (each was searched from when it was judged, and is gone into afterwards all the same)
```

### 4.4 A comparison on the last selector

The last selector of a path may be followed by a comparison. It then keeps only the members for which the comparison holds.

- The regular-expression form `=/pattern/` (or `=/pattern/i`) may end any path, inside a filter or not: `..referer=/^https:/` selects every `referer` whose value matches.
- The other operators need a closing `]` after their operand, so they can only end a filter's path: `[?.price<10]`.
- A comparison needs a member to compare. It follows a selector that names members (a name, an index, a list, a wildcard, an iteration, a regex name) or, inside a filter, a lone `@`. Anywhere else it is `parse-failed`: straight after `$` (`$=/x/`, `[?$=="x"]`), with no path before it at all (`=/x/`), after a filter (`[?.a]=/x/`), after a count condition (`.n;$=/x/`).

Section 5.4 gives the operators.

## 5. Filters

`[?path]` and `[?!path]`. The inner path is evaluated from a *current location*; the filter keeps a location when the inner path, evaluated from it, selects at least one location. A filter applied to a location that is not a container selects nothing.

Filters can follow one another (`[?.a][?.b]` keeps what passes both) and can contain filters, to a depth of `maxFilterDepth`.

An inner path that starts from the root (`$`), or that a count condition sends back to the root (section 7), is evaluated over the whole document, wherever the filter stands. Nothing is closed to it (section 4.3): a search in it sets out from the root and goes into every container below, whatever the searches around the filter have come through. Among themselves, the searches of such an inner path close containers to one another as any searches do.

```
{ "a": { "b": { "items": [ { "x": 1 } ] }, "flag": 1 }, "z": 0 }

..items[?$..flag]        →  [a,b,items,0]     (the inner search finds a.flag from the root, above where the outer one stands)
..[?$..flag]             →  all seven locations below the root
..items[?@.x;$..flag]    →  [a,b,items,0]     (the count condition sends the inner path back to the root)
```

What a filter tests depends on what it is applied to. This is the one place where the dialect departs from ordinary JSONPath, and rules depend on it.

### 5.1 On an array: it selects among the elements

For each element in order, the inner path is evaluated with that element as the current location. Elements that pass are selected.

```
{ "items": [ { "ad": true }, { "id": 2 }, { "ad": false } ] }

.items[?.ad]        →  [items,0] [items,2]
.items[?.ad==true]  →  [items,0]
.items[?!.ad]       →  [items,1]
```

### 5.2 On any other container: it tests the container itself

The inner path is evaluated with the container as the current location. If it passes, the container's own location is selected, once. If not, nothing is.

```
{ "client": { "clientName": "WEB" }, "n": 5 }

..client[?.clientName=="WEB"]   →  [client]
[?.n==5].client                 →  [client]        (the filter tested the root)
[?.n==6].client                 →  nothing
```

So `.items.*[?.ad]`, `.items[*][?.ad]` and `.items[?.ad]` select the same elements, by two different routes.

A container with no members never passes this test, whatever the inner path is, a negated one included: `{}` does not pass `[?!.x]`. (Kept because uBlock Origin does the same.)

In **v2 mode** this case does not exist: a filter on any container selects among its members, as in 5.1.

### 5.3 After `..`: it selects among everything below

`..[?path]` evaluates the inner path with each location below the incoming one as the current location, and selects those that pass. The incoming location itself is not a candidate. This is the same in both modes.

The candidates come in document order: a location, then everything inside it, then its next sibling. This is not the order of section 4.3, which goes container by container.

```
{ "a": { "b": 1, "c": [10, 20], "d": { "e": "x" } }, "list": ["p"] }

..[?$]    →  [a] [a,b] [a,c] [a,c,0] [a,c,1] [a,d] [a,d,e] [list] [list,0]      (every candidate passes: the order they come in)
..[?[0]]  →  [a,c] [list]
..*       →  [a] [list]   [a,b] [a,c] [a,d]   [a,c,0] [a,c,1]   [a,d,e]   [list,0]   (section 4.3, for comparison)
```

### 5.4 Comparisons

Written after the last selector of the inner path; for each member that selector would select, the member's value is compared with the operand. A comparison may also follow a lone `@` (`[?@>2]`, `[?@=="x"]`), comparing the value at the current location.

| operator | holds when |
|---|---|
| `==` | value `===` operand |
| `!=` | value `!==` operand |
| `<` `<=` `>` `>=` | JavaScript's operator of the same spelling, with the conversions it makes; a container is compared as its text (below) |
| `^=` | the value, written as text, starts with the operand |
| `$=` | … ends with the operand |
| `*=` | … contains the operand |
| `=/pattern/`, `=/pattern/i` | the regular expression matches the value written as text |

- "Written as text": a string is itself. A number, a boolean, `null` and `undefined` are written as JavaScript writes them: `10` is `"10"`, `null` is `"null"`. An array is its elements, each written in this same way, joined by commas, with nothing between the commas for an element that is `null` or `undefined`. Any other container is `[object Object]`, and so is an object without a prototype: nothing is asked of the object itself. Nothing a page has put on a prototype changes any of this (section 1).
- The operand of every operator but the regular expression is either JSON (`"text"`, `10`, `true`, `null`, `{…}`) or a single-quoted string (`'text'`, with `\'` for a quote). It runs to the first `]`, so it cannot contain one; an array can therefore not be an operand. An object operand is accepted and is never `===` anything.
- The three forbidden keys are removed from a JSON operand, at every depth.
- `^=`, `$=`, `*=` are promised for string operands only.
- A pattern is read as the pattern of a regex name is (section 4.2): a backslash takes the next character with it, `\/` is a slash, and the pattern ends at the first `/` that no backslash has taken. `i` is the only flag. A pattern that is not a valid JavaScript regular expression is refused (`bad-regex`); one longer than `maxRegexLength` is refused (`regex-too-long`).
- **A comparison on a member that does not exist does not hold.** Not `==`, not `!=`, not negated.

### 5.5 Without a comparison: existence

`[?.a.b]` passes when the path selects something, which is when the member exists. Its value does not matter: `0`, `false`, `""`, `null` all exist.

### 5.6 Negation

`[?!path]`. The `!` belongs to the *last selector* of the inner path and turns its test round:

- a final name, index or list without a comparison: passes when that member does **not** exist (for a list: when one of them does not). The selectors before it must still select something to look in: `[?!.a.b]` does not pass where there is no `a`;
- a final name, index, list, wildcard or lone `@` with a comparison other than a regular expression: passes when the member exists and the comparison does **not** hold.

```
{ "items": [ { "ad": true }, { "id": 2 }, { "ad": false } ] }

.items[?!.ad]         →  [items,1]     (no such member)
.items[?!.ad==true]   →  [items,2]     (exists, and is not true; [items,1] has none, so no)
```

An index is looked for in arrays and nowhere else, and `!` does not change that. Where a final index is applied to anything that is not an array, it has nothing to look in: negated or not, it selects nothing there, and a filter whose inner path comes to nothing else does not pass. `[?![0]]` does not pass on an object, whether or not the object has a member called `0`. In a list applied to a container that is not an array the indices are passed over and the names alone decide: `[?![0,"a"]]` passes on an object that has no `a`, and not on one that has.

```
{ "a": 1, "b": { "c": [1, 2] } }

[?![0]]        →  nothing     (the root is an object; with no action, nothing is removed)
..[?![5]]      →  [b,c]       (the one array below has no element 5; the objects do not pass)
[?![0,"a"]]    →  nothing     (the names alone decide, and there is an `a`)
[?![0,"zz"]]   →  the root    (there is no `zz`)
```

With `..` before the last selector the test is made at every container the search reaches, and one that passes is enough. `[?!..userAgent*="premium"]` therefore passes when *some* `userAgent` below does not contain `premium`.

In front of a regular-expression comparison the `!` changes nothing: `[?!.a=/x/]` selects exactly what `[?.a=/x/]` selects. In front of an inner path that ends any other way, what `!` means is left unspecified (section 13).

## 6. v2 mode

Selected by the prefix `v2:` or by `options.v2 === true`. It changes two things and nothing else:

1. Inside brackets only quoted names and indices are accepted. `[name]`, `[/regex/]` are refused (`parse-failed`). `[*]`, `.name`, `.*` and `./regex/` are unaffected.
2. A filter on a container that is not an array selects among its members (section 5.1) instead of testing the container (5.2).

## 7. Counting what was selected

`{n};$`, `{n,m};$`, `{n,};$`, `{,m};$` and the short form `;$` (which is `{1,};$`) may stand after any selector, and also where no selector stands before them (below). Each is a condition on how many locations have been selected at that point, followed by a fresh start from the root:

- `{n}`: exactly n; `{n,m}`: at least n and at most m; `{n,}`: at least n; `{,m}`: at most m.
- If the condition fails, the whole path (or, inside a filter, the filter's inner path) selects nothing.
- If it holds, the selection is dropped and the path goes on from the root of the document.

```
.items[*]{3};$.n          →  [n] when items has exactly three members, else nothing
.items[?.tags[*]{2};$]    →  the items whose tags has exactly two members
.zz{0};$.n                →  [n] when there is no zz
.n;$                      →  the root, when n exists
```

A count condition may stand where no selector has been applied yet: at the very start of a path, straight after `$` or `@`, or straight after another count condition. There is then exactly one location to count, the one the path is at: the root, or inside a filter the current location.

```
;$.n                 →  what .n selects         (one location, and the short form asks for at least one)
{1};$.n              →  the same
{0};$.n   {2};$.n    →  nothing
.items[?{1};$.n]     →  every item, when the root has an n     (inside the filter, the one location is the item)
.n;$;$.a             →  [a], when n exists                     (the second condition counts the root)
```

An upper bound of `0` (`{n,0}`, `{,0}`) is not promised; write `{0}`.

## 8. Actions

What follows the path decides what `apply` does.

| written | `action` | |
|---|---|---|
| nothing | `remove` | remove each selected location |
| `=` JSON | `assign` | write the value there |
| `+=` JSON | `merge` | copy the operand's members into the object there, or append to the array there |
| `=repl(` JSON `)` | `replace` | rewrite the string there |
| `=call(` JSON `)` | `call` | call a method |

- The operand must parse with `JSON.parse`; otherwise `bad-operand`. The three forbidden keys are removed from it at every depth before anything else.
- The two named actions are written `=repl(` … `)` and `=call(` … `)`, with the closing parenthesis as the last character of the expression. `=name(…)` with any other name made of lower-case letters is `unsupported-action`, judged before the operand is read: `=nope(1)`, `=undefined(1)`. Anything else after `=` is taken as a JSON value, so `=repl`, `=repl(` and `=Repl(1)` are `bad-operand`.
- `=call(…)` with `options.allowCall === false` is `call-disabled`, also judged before the operand.
- Text after the path that is none of these is `parse-failed`.
- An action never creates a location. A path selects only what exists; where nothing is selected nothing is written.

### 8.1 Assign

The value is written at each selected location. Every write is a fresh deep copy of the operand: two locations never share an object, nor do two applications, nor does the document share one with the compiled expression.

If the operand is a string, its first `${now}` is replaced by `Date.now()`, read when `apply` runs, not when the expression is compiled. Only a string operand is treated so; a `${now}` inside an object or array operand stays as it is.

An assignment counts as a change even when it writes the value that was already there.

### 8.2 Merge

What `+=` does depends on what is at the selected location.

**An object that is not an array**, with an operand that is an object and not an array: each member of the operand is written into it, as a fresh deep copy. Existing members keep their place; new ones are appended in the operand's order.

- Shallow (default): an operand member replaces the member of the same name entirely.
- Deep (`mergeMode: 'deep'`): where both the existing and the incoming value are objects that are not arrays, their members are merged in the same way, recursively; otherwise the incoming value replaces the existing one.

**An array**: an operand that is an array has its elements appended, one by one; an operand that is any other object is appended as one element. Each appended value is a fresh deep copy. `mergeMode` makes no difference here.

```
{ "list": [1, 2] }

.list+=[3,[4]]   →  [1, 2, 3, [4]]
.list+={"a":1}   →  [1, 2, {"a":1}]
```

- A merge that ran counts as a change, whatever the operand held: `{}` and `[]` included.
- Everything else does nothing and is not a change: a target that is a string, a number, `null`; an operand that is a number, a string, `true`, `null`; an array operand onto an object that is not an array.

### 8.3 Replace

The operand is an object: `{"regex": "…", "flags": "…", "replacement": "…"}` or `{"pattern": "…", "replacement": "…"}`.

- Only a location whose value is a string is rewritten: `value.replace(re, replacement)`, with everything JavaScript's `replace` means by that (first match only unless the `g` flag is given; `$&`, `$1`, `$$` in the replacement).
- `regex` is a regular expression source, `flags` its flags. `pattern` is literal text: every character stands for itself. When both are given, `regex` is used.
- It counts as a change only if the string came out different.
- A `regex` or `flags` that JavaScript rejects makes the action do nothing, every time. It is not a compile error.
- An operand that is not an object, or has no string `replacement`, or has neither a string `regex` nor a string `pattern`, does nothing.

### 8.4 Call

The operand is an array of at least two items: `[instance, methodName, …arguments]`. In it, an item that is exactly the string `"${obj}"`, `"${key}"` or `"${val}"` stands for, respectively, the container holding the selected location, the member name or index within it, and the value there. Only whole top-level items are replaced; `"x${key}"` and `["${key}"]` are passed as written, and `${now}` is not special here.

An operand that is not an array of at least two items does nothing. Otherwise, for each selected location, `instance[methodName](…arguments)` is called, if and only if:

- the instance is a container or a function (never a string, number, `null`; there is no fallback to any global object),
- the method name is a string and not a forbidden key,
- `instance[methodName]` is a function.

A call that was made counts as a change, whatever it did. A call that was not made does not. If the method throws, `apply` reports `apply-failed`.

```
.list=call(["${val}","sort"])                  sorts the array at .list
.list[*]=call(["${obj}","splice","${key}",1])  removes every element, last first
```

For the root location there is no holding container and no name within one: `${obj}` and `${key}` have nothing to stand for, and a call whose operand has either as an item is not made there. `${val}` is the document.

## 9. What `apply` does with the selection

1. The path is evaluated. If a limit is passed, `apply` returns `{ ok: false, changed: false, count: 0, root: doc, error: 'budget-exceeded' }` and the document is untouched. A limit, or one of the two bounds that close section 11, is only ever passed before anything has been changed, so nothing is half done.
2. Locations selected more than once are acted on once.
3. Assigning, merging, replacing and calling act on the locations one at a time, **the last one selected first**; this shows through `call`. A location that is no longer there when its turn comes is skipped and not counted, whatever the action: its member has been deleted, or its array has become too short to have that index. Only a `call` made at an earlier turn can bring that about. A turn goes by the container that held the location when it was selected: that container is asked whether it still has the member, and the action is carried out in it, wherever an earlier turn has moved the container, out of the document included; the path is not walked a second time. Removing is described in 9.1.
4. `changed` and `count` report what was written or removed.
5. If anything throws on the way (a getter, a frozen object, a method called by `call`), `apply` returns `{ ok: false, changed: false, count: 0, root: doc, error: 'apply-failed' }`. The document may then be partly edited; the caller discards it.

```
{ "list": [1, 2, 3, 4] }

.list[3,2,1,0]=call(["${obj}","pop"])    the turns come for index 0, then 1, 2, 3. Two calls leave [1, 2];
                                         indices 2 and 3 are gone by then and are skipped. count: 2
```

```
[ [1], [2, 3] ]

..[?@!="zz"]=call(["${obj}","shift"])    five locations; the turns come for [1,1], [1,0], [1], [0,0], [0].
                                         The third shifts the root and so takes the array [1] out of the document.
                                         The fourth still shifts that array: it goes by the container. count: 5, and [] is left
```

### 9.1 Removing

- Every selected location is removed, and nothing else, in whatever order the selection came: `.list[2,0]` on `["p","q","r","s"]` leaves `["q","s"]`.
- An array element selected by index is taken out, and the elements after it move down. Several elements of one array are the elements that had those indices before any of them was removed.
- A member of an object is deleted.
- Of two selected locations where one lies inside the other, the inner one is removed first, and both count: removing `..*` from `{ "a": { "b": 1 } }` removes two locations and leaves `{}`.
- A location that is no longer there when its turn comes is skipped and not counted. An object or an array that the document holds in several places has each member to lose only once, by however many paths the member was selected: `[*][0]` on three references to one array takes one element out of it and counts one.
- Arrays are closed up only within the bound of section 11 ("Long arrays"). Where a removal passes it, nothing is removed anywhere and `apply` fails with `budget-exceeded`.
- Removing the root gives `root: null`.

### 9.2 `[-]` and `{-}`: removing higher up

When the path contains `[-]` or `{-}`, a removal does not remove the location the whole path selected. It removes the member that the first `[-]` or `{-}` selected on the way there.

```
{ "items": [ { "ad": 1, "k": 1 }, { "k": 2 }, { "ad": 2 } ] }

.items[].ad    removes the two "ad" members   →  [ { "k": 1 }, { "k": 2 }, {} ]
.items[-].ad   removes the two elements       →  [ { "k": 2 } ]
```

Several selected locations under the same marked member remove it once, and it counts once. Where one marked member lies inside another, both are removed and both count, the inner one first, as 9.1 has it for any two locations:

```
{ "items": [ { "id": 1, "sub": [ { "ad": 1 }, { "k": 1 } ] }, { "id": 2, "sub": [] }, { "ad": 1, "sub": [ { "ad": 2 } ] } ] }

..[-].ad    marks items[2], items[0].sub[0] and items[2].sub[0]; the last lies inside the first.
            Three are removed, count 3   →  { "items": [ { "id": 1, "sub": [ { "k": 1 } ] }, { "id": 2, "sub": [] } ] }
```

With any action other than removal the marks mean nothing: `[-]` is then `[]`.

### 9.3 The root

`$`, an empty path, and a filter that tests the root all select the root location, `[]`. Removing it gives `root: null`; assigning to it gives the new value as `root`; merging into it, or calling on it, leaves `root` the same object.

## 10. The three forbidden keys

`__proto__`, `constructor`, `prototype`:

- are refused as a name anywhere in an expression, quoted or not, in a list or alone, in a filter or not (`proto-key`);
- are never members: no wildcard, iteration, regex name or descendant search selects one or looks inside one, even when the document has an own property of that name (as `JSON.parse('{"__proto__":{}}')` makes);
- are removed from every JSON operand, at every depth, before it is compared, written, merged or passed to `call`;
- are refused as a method name in `call`.

No expression may be able to write to, merge into, or call through an object's prototype. Objects without a prototype (`Object.create(null)`) are ordinary containers.

## 11. Limits

Each can be overridden per compile through `options.limits`. The defaults are `JSONPATH_LIMITS`. Only non-negative integers are promised to work as limits.

| limit | default | what it bounds | over it |
|---|---|---|---|
| `maxExprLength` | 4096 | the length of the expression as given, in UTF-16 units, prefix included. Checked first, before anything is read. | `expression-too-long` |
| `maxSteps` | 128 | the size of the expression (below) | `too-many-steps` |
| `maxFilterDepth` | 16 | how deep filters are nested: `[?.a]` is 1, `[?.a[?.b]]` is 2; filters side by side are not nested | `nesting-too-deep` |
| `maxRegexLength` | 256 | the length of a regular expression's pattern as it will be used (`\/` counted as one character) | `regex-too-long` |
| `maxDepth` | 256 | how far below its starting location a descendant search goes (below) | `budget-exceeded` |
| `maxNodes` | 250000 | the work of one `matches`, `evaluate` or `apply` (below) | `budget-exceeded` |
| `maxResults` | 10000 | how many locations any one selector or filter may select | `budget-exceeded` |

Over a run-time limit, `matches` answers `false`, `evaluate` answers `[]`, `apply` fails as in section 9.

**Size of an expression.** One for the start of the path (written `$` or implied), one for the start of each filter's inner path (written `@`, `$` or implied), one for each selector (a name, an index, a list, a wildcard, an iteration, a regex name, a filter each count one, with or without `..`), two for each count condition. Comparisons and actions weigh nothing.

```
$  1     .a  2     .a.b.c  4     .a[0,1,2]  3     [?.a]  4     [?.a[?.b]]  7     .a;$.b  5     .a[?.b][?.c].d  9
```

**Depth.** A descendant search may enter containers up to `maxDepth` levels below the location it starts from (its members are level one). Meeting a container deeper than that fails the evaluation. Plain child selectors and filters without `..` are not searches and are not limited by depth.

**Work.** What is charged is looking at the members of a container: one unit for each member, each time it is looked at. Going straight to a member by its name or its index costs nothing, so names, indices and lists of them are free. Whatever has to look at every member of a container is charged for every one of them:

| | units, for each container it is applied to |
|---|---|
| `.*`, `[*]`, with or without a comparison | one for each member |
| `[]`, `[-]` | one for each element of an array; nothing on any other container |
| `{}`, `{-}` | one for each member of a container that is not an array; nothing on an array |
| a regex name | one for each member of the object. In a list, each regex name counts for itself. |
| a filter that selects among members (5.1, and every filter in v2 mode) | one for each member: each is a candidate |
| a filter that tests the container itself (5.2) | one for each member of that container, whether the test passes or fails. A container without members costs nothing. |
| `..` with the selector that follows it | one for each location below the starting location: every member of every container from there down. The selector after the `..` costs nothing more, whatever it is: a name, a wildcard, a regex name, or a filter (5.3), whose candidates are those same locations. |

The units add up over the whole of one `matches`, `evaluate` or `apply`. The inner path of a filter is charged like any other path, each time it is evaluated. As soon as the sum passes `maxNodes`, the evaluation fails.

```
{ "a": { "b": 1, "c": 2 }, "d": [7, { "e": 1 }] }

.a.b  0        ["a","d"]  0       .d[1].e  0
.d[*]  2       .a.*=/x/   2       ./^[ad]$/  2
[?.a].d        2    the root is tested, and it has two members
.d[?.e]        2    two candidates
.d[?.e][?.e]   3    two candidates; then the object that was selected is tested, and it has one member
..e  7         ../e/  7           ..*  7         ..[?.e]  7      seven locations below the root
..d[?.e]       9    the search, then two candidates
[?..e]         9    the two members of the root, then the search from it
```

This is a promise about cost, not only a way of counting. No evaluation looks at more members than it is charged for, so no document can make one call do more of this than `maxNodes` allows. A document need not be a tree: where one large object is held in ten thousand places, looking at it costs its members ten thousand times over, and the evaluation ends in `budget-exceeded` when the units run out. It does not go on uncharged.

A filter of 5.2 makes its test once for each container it is applied to, whatever the outcome: a rule that does not apply to a document must not cost more than one that does.

**Results.** The count is per selector, not in total: each selector and each filter may select up to `maxResults` locations over all the locations it is applied to.

**Long arrays.** An array can say it is longer than anything it holds: `list.length = 4e9` costs a page one assignment. Every element a wildcard, an iteration, a filter or a search looks at is a unit of work, and that alone ends such a walk under the default limits. Two things hold on top of it, whatever `limits` says. An array "holds what it says" when it has as many own enumerable properties as its length.

- A wildcard or an iteration does not walk an array longer than 250,000 that does not hold what it says. The evaluation ends as it does over a limit.
- A removal closes up every array it takes an element out of, and closing up is not work as the units count it. So a removal adds up the lengths of the arrays it has to close up, each array once. From the array that takes the sum past 250,000 on, every one of them must hold what it says. If one does not, nothing is removed anywhere and `apply` ends in `budget-exceeded`. For a removal from a single array that is: the array is not longer than 250,000, or it holds what it says.

In which order a removal takes the arrays is not promised (section 13). What can be relied on whatever the order: a removal is carried out where the lengths add up to no more than 250,000, whatever the arrays hold; it is carried out where every array holds what it says, however many and however long they are; and it is refused where the arrays that do not hold what they say add up to more than 250,000.

Going to one element of an array by its index is not a walk: in an array of any length the element can be read, compared and written like any other, and `evaluate` names an element that `apply` will then refuse to remove.

**Arrays as text.** A comparison that needs an array as text (section 5.4) writes out every element of it, and of the arrays inside it. One `matches`, `evaluate` or `apply` writes at most 250,000 array elements, all its comparisons together. The element after that ends the evaluation as passing a limit does. This number is fixed as well: `limits` does not change it.

**What is not counted.** A unit is a member looked at. Two costs are outside the units, and nothing in this section bounds them: the length of text, and the listing of properties that are not members. A comparison reads the text of the value it compares, a `repl` reads and writes the string it is applied to, and a regex name reads each name it is tried on; each costs what its text is long, every time. (An array written as text is bounded in elements, as above; the strings in it are as long as they are.) A property that is not enumerable is no member and costs no unit, yet a container takes as long to list as it has properties, members or not. Nor can the units bound what a document does itself: it is handed in by a page, a member that is an accessor and a container that is a proxy run the page's own code inside the call, and a page that wants a call to be slow needs no long string for it.

Two things can be relied on. The first is about cost. On a document that JSON text can describe, a call costs no more than the limits of this section allow, the closing up after a removal (which "Long arrays" bounds), and one reading of its text for each comparison, each replacement and each try of a regex name. Where the expression compares every string once, that is no more than the text of the document; where it leads many candidates to the same string (a filter whose inner path starts from the root, or searches below each candidate), that string is read once for each of them. The second is about whose code runs. The module runs nothing of the page's on its own account: page code runs inside a call only as an accessor or a proxy of the document itself, as the method a `call` action names, or, where a member the module goes to read or write is not there, as an accessor the page has put under that name or index on a prototype. A member is not there in a hole of an array, and where an accessor or a proxy of the document has taken it away, or only claimed to have it, after it was listed. A document that JSON text can describe has none of these, so on it no page code runs unless a `call` names it.

## 12. Error codes

`compile` reports the first problem it meets, reading left to right. Where an expression has more than one, only these orders are promised: `not-a-string`, `empty-expression` and `expression-too-long` come before everything; an action's name is judged before its operand.

| code | when |
|---|---|
| `not-a-string` | the expression is not a string |
| `empty-expression` | `''`, or nothing but spaces; either of them after `v2:` |
| `expression-too-long` | longer than `maxExprLength` |
| `parse-failed` | the text is not a path followed by an optional action: `.`, `.a.`, `.a[`, `.a[?.b`, `.a b`, `.a<5`, `.[0]`, `v2:.a[b]`, `@.a`, `$=/x/` |
| `too-many-steps` | size over `maxSteps` |
| `nesting-too-deep` | filters nested deeper than `maxFilterDepth` |
| `proto-key` | a forbidden key used as a name |
| `bad-operand` | an action's operand is not JSON: `.a=`, `.a=x`, `.a+=`, `.a=="x"` outside a filter, `.a='x'` |
| `bad-regex` | a regular expression JavaScript rejects, in a name or a comparison |
| `regex-too-long` | a pattern longer than `maxRegexLength` |
| `unsupported-action` | `=name(…)` where name is not `repl` or `call` |
| `call-disabled` | `=call(…)` with `allowCall: false` |
| `budget-exceeded` | from `apply`: a run-time limit was passed, or one of the two bounds that close section 11; nothing was changed |
| `apply-failed` | from `apply`: something threw |

## 13. Left unspecified

No recorded case depends on any of these, and nothing outside the module may depend on them either: what the module does here can change without this text changing. Whoever settles one of them moves it into the sections above and records cases for it.

- What `!` means in front of an inner path that ends in a filter, in `$`, in a lone `@` without a comparison, in a count condition, or in a wildcard, `[]`, `{}` or regex name without a comparison.
- Which error an action name with empty parentheses gives (`=nope()`), and whether white space may follow the closing parenthesis of `=repl(…)` or `=call(…)`.
- What a `repl` operand means when `flags` is not a string, or when `regex` is there but is not a string.
- Whether white space other than single spaces may stand between selectors; whether a space may stand before a leading `$`, or inside a token (`[ * ]`, `{ 2 };$`).
- Whether the items of a bracketed list may be written without commas (`[0 1]`, `["a" "b"]`).
- Whether anything may stand between a single-quoted operand and the closing `]`.
- Whether a `.` or `..` may stand directly before a count condition (`.a.;$`).
- What a filter with an empty inner path selects (`[?]`).
- What a quoted number, or a regular-expression name, selects from an array (`.list["0"]`), what it costs there, and what removing it does.
- Whether `length` is a member of an array (`.list.length`, `.list.length=0`), and what a name that is not an index selects from an array at all.
- What an upper bound of `0` means in a count condition.
- What `^=`, `$=`, `*=` do with an operand that is not a string.
- Which of several problems in one expression is reported (beyond section 12).
- What limits that are not non-negative integers do, and what `maxResults: 0` allows.
- Whether an own property named by one of the three forbidden keys is counted where the members of a container are charged as work.
- Arrays with holes, beyond what section 11 says of long arrays; members that are accessors, not enumerable, or named by symbols; containers that are not plain objects or arrays (`Date`, `Map`).
- In which order a removal takes the arrays it has to close up, and so what it does where the lengths add up to more than 250,000 and only some of the arrays hold what they say (section 11).
- Cyclic documents, beyond this: the evaluation ends, and everything that can be reached without going through a container twice is found.
- What `root` is after `apply` on a document that is `undefined`.
- Whether `${now}` is read once per `apply` or once per location.
- The state of the document after `apply-failed`.
- How deeply an operand may nest before it is no longer cleaned and copied, if there is such a depth at all.
- Whether the arguments `call` takes from the operand are passed as fresh copies. Copying them would be consistent with 8.1.

## 14. The recorded cases

`tests/jsonpath-corpus/jsonpath.corpus.test.mjs` replays `cases/paths.json` and prints, for a difference, the call, what is expected and what came back. Documents are named in `cases/docs.json`; the few that JSON cannot describe (cyclic, with a throwing getter, with `undefined` members, holding one object or one array in many places, with arrays that say they are longer than they are) are built by `corpus-lib.mjs`. For the largest documents a case gives lengths and counts in place of whole results. The clock is stopped at a fixed time while the cases run.

Sections of the cases: `shipped` (every expression in the vendored filter lists, on documents shaped for them), `selectors`, `spaces`, `v2`, `compare`, `filters`, `counts`, `assign`, `merge`, `replace`, `call`, `apply`, `forbidden`, `documents`, `limits`, `errors`, `examples` (the ones this text gives), `generated` (1,900 expressions built from the forms above over 60 generated documents), and `decided`.

`decided` holds the cases for the corners this text settles one by one: a leading `@` (4.1), a quoted star (4.2), a backslash in a pattern (4.2, 5.4), a search on a document that leads back into itself, searches inside searches on such a document and what a search that has ended leaves behind (4.3), a comparison with nothing to compare (4.4), a search from the root inside a filter (5), the order of the candidates after `..` (5.3), an object without a prototype as text (5.4), `!` before a regular expression and an index on what is not an array (5.6), a count condition with nothing before it (7), an action called `undefined` (8), `+=` onto an array (8.2), `repl` without its strings (8.3), `call` on the root (8.4), a location that is gone by its turn and one whose container has moved by then (9), index lists out of order and an array held in several places (9.1), marks inside marks (9.2), what work costs, long arrays, closing up after a removal and arrays as text (11), a blank expression (12), inherited members (3), and `null` where the options go (2.1). Each of those cases names its point, and `cases/decisions.json` repeats what was settled, a sentence a point. Two cases of `limits` name a point as well.

The last tests in the file ("contract: …") check the surface of section 2 directly, and that 4,000 scrambled expressions make nothing throw.

`tests/jsonpath-corpus/bench.mjs` times the module on the shipped expressions and at the limits, beside the figures in `bench-baseline.json`. Three of its rows are the ones the last paragraph of "Work" in section 11 is about.

`src/shared/jsonpath.test.mjs` is the module's own test file: the same behaviour, written out by hand for the cases that matter most.
