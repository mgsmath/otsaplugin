# Building in GitHub Codespaces

This repository uses the standard-library Python build tools and a dependency-free
Node test suite. The dev container includes Python 3 and Node.js.

## 1. Open the codespace

Create a codespace for this branch or reopen the repository in a Dev Container.

## 2. Fetch the Sefaria export

The build reads a local checkout of
[Sefaria-Export-Archive](https://github.com/Sefaria/Sefaria-Export-Archive); it does
not download text at runtime. The expanded library scans all English-bearing work
directories under Tanakh, Mishnah, Talmud, Halakhah and Musar. One script fetches
the pinned commit, retries the parts that depend on the network, and reports what
landed:

```sh
build/fetch_export.sh          # -> ref/Sefaria-Export-Archive
```

It reads the roots from `build/scope.py`, so widening the build widens the fetch
with it, and it pulls only the two kinds of file `build/pipeline.py` opens —
every `<work>/English/*.json` and each work's `Hebrew/merged.json`. Measured
against the pinned commit that is **2.3 GB / ~9,900 files**, where checking out
all five roots is **4.7 GB / ~16,300 files**; the difference is Hebrew
per-version files, Targum and other languages the pipeline never reads, so the
libraries are identical either way. It finishes by auditing the checkout against
the pinned tree, which is also why it is safe to re-run and safe to restore from
a CI cache.

The equivalent by hand, if you want everything under those roots:

```sh
git clone --filter=blob:none --no-checkout \
  https://github.com/Sefaria/Sefaria-Export-Archive.git ref/Sefaria-Export-Archive
git -C ref/Sefaria-Export-Archive sparse-checkout init --cone
git -C ref/Sefaria-Export-Archive sparse-checkout set \
  json/Tanakh json/Mishnah json/Talmud json/Halakhah json/Musar
git -C ref/Sefaria-Export-Archive checkout 3f1013631fdfe452e953a93a2c5f921319e394ed
```

The pinned commit lives in `build/sefaria-export.pin`, shared by
`build/fetch_export.sh` and `build/build_all.sh`. `ref/` is gitignored and never
enters the repository history.

## 3. Build, test and pack

```sh
./build/build_all.sh
```

The build produces:

- `dist/otsaplugin.otzplugin`: Full, with the extended library built in.
- `dist/otsaplugin-lite.otzplugin`: English Lite, with Tanakh, Mishnah and
  Talmud built in.
- `dist/otsaplugin-extended.otzenpack`: the optional add-on. It contains
  only works that are in Full and not already bundled with English Lite.

To regenerate the optional add-on from the two manifests after building:

```sh
python3 build/make_otzenpack.py --pack-dir dist/extended-pack \
  --exclude-manifest dist/pack/manifest.json \
  --out dist/otsaplugin-extended.otzenpack
```

The shipped build uses the same licence policy for both editions. Books or
passages with no eligible English text remain absent.

## 4. Validate

The official [Otzaria plugin validator](https://github.com/Otzaria/otzaria-plugin-validator)
is dependency-free. Zero errors and zero warnings are required before shipping,
and the release workflow refuses to publish a pack that fails it:

```sh
git clone --depth 1 https://github.com/Otzaria/otzaria-plugin-validator.git /tmp/otzaria-plugin-validator
node /tmp/otzaria-plugin-validator/src/cli.js plugin --fail-on-warnings
```

It enforces the store's limits as well as the code — among them that the plugin
`name` is at most 14 characters and identical to `contributes.toolTab.title`.

## 5. Download the plugin

Download one `.otzplugin` from the Codespaces Explorer and install it in
Otzaria. Use Full for the extended library without a second download, or use
English Lite and optionally add the `.otzenpack` under **Settings → Translation
libraries** in the plugin. Both editions offer the same library checklist.

You can find packaged builds in [Releases](https://github.com/mgsmath/otsaplugin/releases).
See [RELEASES.md](RELEASES.md) for the release files.

## Notes

- The export checkout, `dist/`, and generated `plugin/data/` are gitignored.
- The plugin itself works offline and declares no network permission.
- The UI follows English/LTR regardless of the host app's locale; Hebrew source
  text remains RTL.
