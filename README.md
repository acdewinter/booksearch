# Shelfmark

Search a big list of audiobook commands, ask for a file over IRC with one
click, and have it saved to a folder of your choice.

The list is a text file where every file has a line like this:

```
!TrainFiles f77467ded33c | Aaron, Rachel - By a Silver Thread (audiobook).zip ::INFO:: 306.00MB
```

Lists without the id and the bar work too (`!Bsk Some Book.epub ::INFO:: 716.79KB`),
as do folder headings written either as `/a/b` or as `a\b` with a row of `=` below.

Shelfmark loads that file into a database and lets you search it by author,
title, series or show. Then either:

- **copy** the command (everything from `!` to the file extension) to your
  clipboard and paste it into your own IRC program, or
- connect Shelfmark itself to the IRC channel, so that clicking a file sends
  the command there and the file the bot sends back (over DCC) is saved to
  your download folder.

Connected to your [Hardcover](https://hardcover.app) account, it also shows
your library, and picking a book there looks for it in the lists.

What you download becomes your **collection**: each file tied to its title,
with the cover and details from Hardcover. Books you have already can be
uploaded into it, and a PDF or Kindle file made into an epub on the way. The epubs in it can be read on an
Android phone with **Shelfmark Reader**, the companion app in `android/`,
which keeps the books on the phone and reports back how far you are.

## Using it

- **Search**: type any words. Every word has to appear in the file name or in
  one of its folders, and each word matches the start of a word, so `sand mist`
  finds Sanderson's Mistborn.
  - `"the stand"` matches the exact phrase.
  - `king -abridged` leaves out anything containing "abridged".
- **Copy**: click a row (or move with <kbd>↓</kbd>/<kbd>↑</kbd> and press
  <kbd>Enter</kbd>). **Copy all** copies every command in that block, one per line.
  Rows you have copied keep a "Copied" mark in that browser, which helps when
  working through a series.
- **Browse**: with the search box empty you can walk the folders (A–Z authors,
  shows). Clicking a folder name anywhere opens it; typing then searches inside
  that folder only.
- **Books and audio / All files**: audio files, archives and ebooks (epub,
  mobi, azw3, pdf, comics and similar) are always shown. Covers, logs, cue sheets and playlists are
  hidden unless you switch to *All files*.
- **Lists** (top right): load as many list files as you like, several at once
  if you want. They are searched together, and each list shows up as a folder
  of its own, so you can still browse or search just one of them. A file that
  looks like a newer copy of a loaded list (same name, different date) is
  offered as a replacement for it; anything else is added. Lists can be
  removed again. If any file cannot be read, nothing changes.

### Your Hardcover library

With Hardcover set up (see [Signing in](#signing-in)), the **Library** page
shows the books you have marked on Hardcover (want to read, reading, read,
paused, did not finish) and the books on your lists, with their covers,
authors, series, ratings and dates.

- Filter by status, by one of your lists, or by typing part of a title,
  author, series or genre. Sort by date added, title, author, series, rating
  or year, and switch between covers and a table.
- **Pick a book** to look for it in the lists. The search page opens with the
  book above the results and the search that found it in the box, where you
  can change it. From there everything works as usual: click a file to ask
  for it, or copy its command.
- File names follow no single convention, so the search is built from what
  they have in common: the author's surname and the telling words of the
  title, without "the", punctuation or subtitle (`sanderson final empire`).
  If that finds nothing, it tries the co-authors, the title before or after a
  colon, the title of your edition and the book's other titles, and then the
  title without an author. The panel shows each search that found something,
  along with the series and everything by the author, so one click widens or
  narrows it.
- The library is copied from Hardcover when you sign in and again when you
  open the page after six hours, or when you press **Sync now**. Nothing is
  ever changed on Hardcover.

### Your collection

The **Collection** page shows the books you actually have: the files in your
download folder, each tied to a title. A file gets its title in one of two
ways.

- **From a book in your Library.** Pick the book, and get a file for it from
  the search that opens. When the download finishes, the file is added to the
  collection under that book by itself. (The panel above the results says so,
  and says "Have it" once you do.)
- **From the file.** Anything else in the download folder, including what
  you [upload yourself](#uploading-your-own-books), waits under **Not
  sorted yet**. Press **Add to collection** and say which book it is: an epub
  tells its own title and author, which is looked up for you; for other files
  the file name is used. Pick the book from the results, or change the words
  and look again. A book that is not on Hardcover can be added by hand, or
  with what the file says about itself.

Good to know:

- The lookup always searches the books in your Hardcover library. To find
  *any* book on Hardcover, the app needs one more permission: on Hardcover,
  open your app under **Settings → Hardcover API → Developer Apps** and allow
  the scope `read:catalog:search`, then follow the "sign in once more" link
  in the lookup. Nothing is ever changed on Hardcover.
- A title can have several files (an epub and the audiobook, say). Picking a
  book in the collection shows them, with **Save** to download one to the
  computer you are at, **Untie** to take a file off its title, and **Find
  more files** to look in the lists again.
- **Audiobooks** are added the same way. A folder of audio files counts as one
  audiobook (folders named CD 1, Disc 2 and so on inside it are taken along
  in order), and so does a single `.m4b` or `.mp3`. Loose parts lying side by
  side in the download folder are offered together. When you say which book
  it is, the titles already in your collection come first: pick the one that
  has the ebook and the audiobook is added to it, or pick or type another and
  it becomes a title of its own.
- An audiobook that arrives as a `.zip` is unpacked into a folder beside it
  when you add it, since nothing can play out of an archive. The archive is
  deleted afterwards unless you untick that; one that was unpacked for a book
  you asked for from your Library is kept, with **Delete the archive** on
  the title. `.rar` archives are not unpacked: unpack those yourself, into a
  folder of their own.
- Files stay where they are in the download folder. The collection only
  remembers which file is which book, so removing a book from it deletes
  nothing. A file you rename or move keeps its title; a file you delete is
  shown as missing.
- Books that are in your collection are marked **Have it** on the Library
  page, which also gets an **In my collection** tab.
- The download folder and the collection are shared by everyone who can sign
  in. How far a book was read is kept per person.

### Uploading your own books

**Upload** on the Collection page takes books from the computer or phone the
page is open on and puts them in the download folder, next to what came over
IRC. Choose them, or drop them anywhere on the page; several at once is fine.

- **An epub** is uploaded as it is. With one book, the app goes straight on
  to asking which book it is; with several, they wait under **Not sorted
  yet**.
- **Anything else** (a PDF, a Kindle file such as MOBI or AZW3, a Word or
  OpenDocument file, RTF, TXT, FB2) has **Convert to epub** ticked beside
  it. It is then uploaded and made into an epub on the server, which reads
  better on a phone than a PDF and is what the reader app opens. The epub
  shows up under **Not sorted yet** when it is ready, which takes from under
  a minute to several for a long book with pictures. Files are converted one
  at a time. While one is being made, its row says what calibre is doing
  (reading the file, tidying the text, writing the epub) and since when,
  with **Stop** beside it, and the page says when each is done.
- Once its epub is made, the file you uploaded is deleted from the server,
  unless you tick **Keep the original files on the server too**. Your own
  copy is never touched. If no epub could be made, the file stays and the
  page says why.
- **Convert to epub** is also on any file that is in the folder already: on
  a PDF or Kindle file under **Not sorted yet**, and on a title that has no
  epub. That file stays; the epub is written beside it, and joins the title
  the file belongs to.
- Only ebooks are taken, up to `MAX_UPLOAD_MB` each (512 MB unless you change
  it). A file sent a second time is not doubled.

Converting is done by [calibre](https://calibre-ebook.com), which has to be
installed on the machine Shelfmark runs on; DEPLOYMENT.md says how. Without
it everything else works, uploads included, and the Upload dialog says that
files are kept as they are.

What to expect from a converted PDF: a PDF is lines placed on pages, not
paragraphs and chapters, and calibre has to guess those back. A novel made
from text usually comes out well. A book in columns, or one full of tables,
formulas or footnotes, comes out readable but untidy. A scan (pictures of
pages, with no text in them) cannot be converted at all, and the app says so
instead of making an epub of pictures. Files protected with DRM, as bought
Kindle books are, cannot be converted either.

### Reading on your phone

**Shelfmark Reader** is an Android app for the epubs and audiobooks in your
collection. It lists them with their covers, brings the ones you pick onto
the phone so they can be read or listened to without a connection, and tells
Shelfmark how far you are, which the Collection page then shows. For a title
that has both, it carries your place from the text to the recording and back.

Getting it going:

1. Build the app (see [The reader app](#the-reader-app) below) and install
   the APK on your phone.
2. In Shelfmark, open **Collection → Reader app**. It shows the address to
   give the app and a pairing code that works once, for ten minutes.
3. Type both into the app. Or do step 2 in the phone's own browser and press
   **Open in the reader app**: the app opens already paired.

A paired phone can read the collection, fetch and play its files and report progress,
and nothing else: it cannot search the lists, ask for files or see the IRC
side. The **Reader app** dialog lists the paired devices and removes any of
them, which ends that phone's access at once. A Shelfmark without any
sign-in needs no code, only the address.

In the app:

- **Touch a book** to bring it onto the phone and open it. Touch and hold for
  removing it from the phone again. Books you are reading come first.
- **Turn pages** by touching the right or left side of the page, by swiping,
  or with the volume keys. **Touch the middle** for the bars: the contents,
  a slider through the whole book, and **Aa** for the settings.
- **Aa** has the brightness (from 100% down to 1%, which is darker than the
  phone's own slider goes), four themes (Light, Stone, Dark, and Night, which
  takes the blue out of everything on screen), a slider that takes out as
  much blue as you like in the other themes, the typeface, text size, line
  spacing, margins and alignment, and how pages turn.
- **Progress** is saved on the phone as you read and sent to Shelfmark every
  twenty seconds or so and when you leave the book. Without a connection it
  is sent the next time there is one. If the book was read further somewhere
  else, opening it offers to go there.

Audiobooks, which have a small pair of headphones on their cover:

- **Touch an audiobook** for the player. It plays straight from Shelfmark, so
  nothing has to be fetched first; **⋮ → Download to this phone** keeps the
  whole audiobook on the phone for listening without a connection.
- **The player** has play and pause, two buttons that skip back and on (15
  and 30 seconds unless you change them), the chapter before and after, and
  a slider over the chapter or the whole book (touch the words under it to
  switch). Below those: the **speed** (half to three times, the voice keeps
  its pitch), a **sleep timer** (minutes, or the end of the chapter; the
  voice fades out), the **chapters**, **bookmarks**, and, for a title with an
  ebook, **Read**. **⋮ → How it plays** has the length of the skips, starting
  a little earlier after a pause, and shortening silences.
- **It goes on playing** with the screen off or another app open, with its
  buttons in the notification and on the lock screen. A headset's buttons
  work: next and previous go by chapter. Pulling the headphones out pauses.
  The first time something is played, Android asks whether the app may show
  that notification.
- **Reading and listening in step.** For a title with both an ebook and an
  audiobook, the headphones in the reader's top bar play the recording from
  the page you are on, and **Read** in the player opens the text at what you
  were hearing. Touching the title on the shelf opens whichever of the two
  you used last (touch and hold for the other), and if you got further in
  the other one since, it offers to go there.

  How close this lands: Shelfmark pairs the chapters of the recording with
  the chapters of the book by their names and lengths, and inside a chapter
  goes by how far through it you are. That is usually the right page or the
  one next to it, not the exact word; a narrator who speeds up, a long
  quotation or an abridged recording moves it. The title's entry on the
  Collection page says whether the chapters were found. When they were not
  (a recording that is one long file without chapter marks, say), the place
  is carried over only roughly, by how far through the whole book you are.
- Bookmarks and the player's settings stay on the phone. Where you are is
  sent to Shelfmark like reading progress.

### Downloading over IRC

Open **Downloads** and press **Set up the connection**: server, nickname and
channel are all it needs. Once that is saved:

- **Clicking a file asks for it.** The row shows how it is going (Queued,
  Asked, a percentage, Saved). The small copy button at the end of the row
  still copies the command. For a second or two after clicking, **Undo** takes
  the request back before it reaches the channel.
- **Get all** asks for every file in a block, one after the other.
- **Downloads** shows the queue with progress, speed and time left, the
  finished files, and the messages from the server and the bot. You can type
  to the channel there too, or use `/msg nickname text`.
- Requests go out one at a time by default, and wait while the bot is not in
  the channel. Both can be changed under **Settings → More options**.
- A file from the bot you asked is accepted by itself. A file you did not
  ask for waits for you to press **Accept** if it comes from a sender in your
  lists (`!TrainFiles …` makes `TrainFiles` one), and is refused if it comes
  from anyone else. See *Which files are accepted* in DEPLOYMENT.md.
- An interrupted download keeps its partial file (`name.part`) and continues
  from there when you press **Try again**.
- The app stays connected, and reconnects after a restart, until you press
  **Disconnect**.

## Run it on your own computer

Needs [Node.js](https://nodejs.org) 24 or newer. There is nothing to install
or build: the app uses only what ships with Node.

```
npm start
```

Open <http://localhost:3000> and upload your list files. To load lists from the
command line instead (with the server stopped):

```
npm run import -- path/to/list.txt path/to/another-list.txt
```

A file with the same name as a loaded list (ignoring the date) replaces it;
any other file is added.

To try the IRC side without touching a real network, start the practice
server in a second terminal. It has a bot called `TrainFiles` that answers
every command with a generated 40 MB file:

```
npm run fake-irc
```

Then set up the connection with server `127.0.0.1`, port `6667`, secure
connection off, any nickname, channel `#books`, and under More options tick
**Allow senders on a private network**.

To try uploading and converting, install calibre (on a Mac it is found in
`/Applications` by itself), or use the stand-in that writes a practice epub
whatever it is given:

```
EBOOK_CONVERT=dev/fake-ebook-convert.js npm start
```

There is a practice Hardcover too, with a small library whose books are
partly in `test/fixtures/sample-list.txt`. Signing in approves by itself:

```
npm run fake-hardcover
HARDCOVER_CLIENT_ID=practice HARDCOVER_CLIENT_SECRET=practice \
  HARDCOVER_API_URL=http://127.0.0.1:4010 HARDCOVER_WEB_URL=http://127.0.0.1:4010 npm start
```

## The reader app

The Android app is in `android/`. It is written in Kotlin and is not in any
store: you build the APK yourself and copy it to the phone.

```
android/build-apk.sh
```

That needs [Android Studio](https://developer.android.com/studio) installed
(for the Android SDK and its Java), nothing else. It runs the app's tests
and leaves `android/shelfmark-reader.apk`. Copy that file to the phone and
open it there (Android asks once whether your file manager may install
apps), or with the phone on a USB cable: `adb install -r android/shelfmark-reader.apk`.

`android/build-apk.sh --publish` also copies the APK into `public/`, and
then Shelfmark offers it for download in the **Reader app** dialog, which is
the easy way to get it onto the phone. Run it on the computer that has
Android Studio, not on the server: commit `public/shelfmark-reader.apk`,
push, and update the server the way you always do (`git pull` and the
install script, or a redeploy). The server needs no Java, only that file.

The APK is signed with the key Android Studio keeps on the computer that
built it (`~/.android/debug.keystore`). An update built on the same computer
installs over the old one. One built somewhere else is refused until the app
is uninstalled first; the books on the phone go with it, what you have read
does not, since Shelfmark has that.

The page engine (how a chapter becomes pages, and how they turn) is plain
JavaScript and CSS in `android/app/src/main/assets/reader`. To try it in a
browser on any epub, without a phone:

```
node dev/reader-harness.js path/to/book.epub
```

## Signing in

Out of the box the app is open to anyone who can reach it. There are two ways
to close it, and they can be combined.

**An app password.** Set `APP_PASSWORD` and the app shows a sign-in page.

**Sign in with Hardcover.** This is also what brings your library in.

1. On Hardcover, open **Settings → Hardcover API → Developer Apps** and create
   an app of the type **Web app (server-side)**.
2. As its redirect URI give the address of this app followed by
   `/oauth/callback`, exactly as you open it: `http://localhost:3000/oauth/callback`
   on your own computer, `https://books.example.com/oauth/callback` once it is
   deployed. Hardcover requires `https` for anything but localhost.
3. Allow it the scopes `read:me:content`, `read:library` and `read:lists`.
   Device authorization can stay off. Also allow `read:catalog:search` if
   you want to tie files to books that are not in your library (see
   [Your collection](#your-collection)); the app only asks for it when you
   tell it to.
4. Put the client id and the secret in `HARDCOVER_CLIENT_ID` and
   `HARDCOVER_CLIENT_SECRET`, and restart the app.

Who gets in with Hardcover:

- With `HARDCOVER_ALLOWED_USERS` set (usernames, comma separated): those
  accounts, each with their own library.
- Otherwise only the **owner**: the first account that signs in. If
  `APP_PASSWORD` is set as well, that first time needs the password too (sign
  in with it, then press **Connect Hardcover**), so nobody else can claim the
  app before you. To start over, delete `auth.json` in the data folder.
- Anyone who has signed in with the app password can connect their own
  Hardcover account for as long as that session lasts.

Sessions last 30 days and are kept in `sessions.json`. The Hardcover tokens
(in `hardcover/accounts.json`) only allow reading; **Disconnect Hardcover**
under the account button revokes them and deletes the copy of your library.
The IRC connection, the download queue and the collection are shared by
everyone who can sign in. Phones paired with the reader app are kept in
`devices.json` (only a fingerprint of each phone's token, not the token) and
belong to the account that paired them: disconnecting Hardcover unpairs them
too.

## Deploying

See [DEPLOYMENT.md](DEPLOYMENT.md) for a Proxmox LXC container or Coolify, step
by step.

## Settings

All optional, set as environment variables (or in a `.env` file locally, see
`.env.example`).

| Variable        | Default  | What it does |
|-----------------|----------|--------------|
| `PORT`          | `3000`   | Port the app listens on. |
| `DATA_DIR`      | `./data` (`/data` in Docker) | Where the database and the uploaded list are kept. |
| `APP_PASSWORD`  | empty    | If set, the app asks for this password before showing anything. |
| `APP_USERNAME`  | empty    | If set together with the password, this exact username is required too. |
| `HARDCOVER_CLIENT_ID`, `HARDCOVER_CLIENT_SECRET` | empty | From your app on Hardcover. With both set, people sign in with Hardcover and get the Library page. See [Signing in](#signing-in). |
| `HARDCOVER_ALLOWED_USERS` | empty | Hardcover usernames that may sign in, comma separated. Empty: only the first account that signs in. |
| `APP_URL`       | empty    | The address people open the app at, such as `https://books.example.com`. Only needed if the redirect to Hardcover comes out with the wrong address behind your proxy. |
| `MAX_UPLOAD_MB` | `512`    | Largest single file that can be uploaded: a list, or a book for the collection. |
| `CONVERT_TIMEOUT_MIN` | `60` | How many minutes one conversion to epub may take before it is stopped. |
| `EBOOK_CONVERT` | empty    | Where calibre's `ebook-convert` program is, for making epubs out of other ebooks. Empty: it is looked for on the `PATH`, in `/opt/calibre` and in `/Applications/calibre.app`. |
| `DOWNLOAD_DIR`  | `downloads` inside `DATA_DIR` (`/downloads` in Docker) | Where files received over IRC are saved. |
| `DCC_PORTS`     | empty    | Ports the app may accept connections on, such as `50000-50010`. Only needed for senders behind a firewall; see DEPLOYMENT.md. |
| `DCC_PUBLIC_IP` | empty    | Your public IP address, for the same case, if the app cannot work it out. |

The IRC server, nickname, channel and passwords are set in the app
(**Downloads → Settings**), not here. They are stored in `irc-settings.json`
in the data folder.

## How it works

- `server/parse.js` reads the list format. A line starting with `/` names the
  folder for the commands that follow; a line starting with `!` is a command.
- `server/build.js` writes a fresh SQLite database (tables `folders` and
  `files`, plus full-text indexes) into its own file. Only when that succeeds
  is it swapped in for the live one.
- `server/library.js` runs the searches. `server/index.js` is the web server.
- `server/auth.js` keeps the sessions and decides who may sign in.
- `server/hardcover/client.js` talks to Hardcover (the OAuth sign-in and the
  GraphQL API), `library.js` holds the queries and tidies the answers,
  `service.js` keeps the tokens, the synced libraries and the covers, and
  `routes.js` is their part of the web API.
- `server/match.js` turns a book into the searches that find it in the lists.
- `server/collection/store.js` is the collection: which file in the download
  folder is which title, and how far each was read. `routes.js` next to it is
  its part of the web API, including what the reader app uses. `server/epub.js`
  reads an epub's own title, author, cover and chapters, with `server/zip.js`
  to open it (and to unpack an audiobook that came as an archive).
- `server/convert.js` runs calibre's `ebook-convert` to make an epub out of
  another ebook, as a process of its own that is stopped if it takes too
  long. The store decides what is converted and where the epub goes; uploads
  come in through `routes.js`.
- `server/audio.js` reads what an audio file says about itself: how long it
  is, its title, chapters and cover, for MP3, M4B/M4A, FLAC, Ogg and WAV.
  `server/sync.js` pairs the chapters of an audiobook with those of the epub
  of the same title, which is what lets the reader app carry your place from
  one to the other.
- Pairing a phone lives in `server/auth.js`, next to the sessions.
- `server/irc/client.js` is the IRC connection, `server/irc/dcc.js` receives
  one file, and `server/irc/manager.js` ties them to the queue and the
  settings. `server/irc/routes.js` is their part of the web API, including
  the live stream of events the page listens to.
- `public/` is the page itself: plain HTML, CSS and JavaScript, no build step.
- `server/lists.js` keeps the list files you loaded. The database is always
  built from all of them together, so adding, replacing or removing a list
  builds it again (about 15 seconds for two million files).
- The data folder holds `library.db` (the database), `lists/` and
  `lists.json` (the list files you loaded, kept so the database can be
  rebuilt after an app update), `irc-settings.json` and `irc-state.json`
  (the download queue), `sessions.json` and `auth.json` (who is signed in, and
  who owns the app), `hardcover/` (tokens, one synced library per account,
  and the covers), `collection.json` and `collection-covers/` (the collection
  and reading progress), `devices.json` (the paired phones), and `calibre/`
  (calibre's own settings) with `convert-tmp/` (emptied after each conversion).
- `android/` is the reader app. `data/Api.kt` talks to the server and
  `data/Library.kt` keeps what the phone knows; `epub/EpubBook.kt` opens a
  book; `reader/` shows it (the web view that serves the book out of the epub,
  the screen's brightness and colour, the settings); `audio/` plays
  audiobooks (`Playback.kt` is the player's state, `PlaybackService.kt` keeps
  it going in the background, `PlayerScreen.kt` is what you see); `ui/` is
  the list of books and the pairing screen. Playing uses Google's Media3
  library, the app's one dependency beyond Android's own.

## Tests

```
npm test
```

The IRC tests run against the practice server in `dev/fake-irc.js` and the
Hardcover tests against the one in `dev/fake-hardcover.js`, so they need no
network. Converting is tested with `dev/fake-ebook-convert.js` in calibre's
place, so the tests say nothing about what calibre itself makes of a book. The reader app has tests of its own (opening epubs, tidy and
awkward ones, and places in audiobooks), which `android/build-apk.sh` runs
before it builds.

`node dev/make-epub.js "data/downloads/Practice Book.epub"` writes a small
epub into the download folder, to try the collection and the reader app with.
`node dev/make-audio.js "data/downloads/Practice Book (audiobook)"` writes a
folder of twelve short audio files, "Chapter 1" to "Chapter 12", that go with
it: add both to the same title to try reading and listening in step. (They
hold a ticking, not the text read aloud.)

## Fonts

Bricolage Grotesque (SIL Open Font License) and Ubuntu Sans Mono (Ubuntu Font
Licence) are bundled in `public/fonts`, so the page makes no outside requests.
Book covers are fetched from Hardcover by the server and kept in the data
folder.
