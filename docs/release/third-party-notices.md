# Third-party notices

OpsGraph's original source is licensed under
[Apache-2.0](../../LICENSE). Dependencies and bundled native components retain
their own licenses. Every native bundle preserves the original dependency wheels
and includes the supplemental notices below.

| Component | Included material |
| --- | --- |
| pglast 7.18 | [GPLv3](notices/GPL-3.0.txt), [project header](notices/pglast-7.18-project-header.txt), [libpg_query license](notices/libpg_query-LICENSE.txt), [PostgreSQL notice](notices/PostgreSQL-17.7-COPYRIGHT.txt), [Bison exception](notices/libpg_query-Bison-NOTICE.txt), [protobuf-c notice](notices/libpg_query-protobuf-c-NOTICE.txt), and [xxHash notice](notices/libpg_query-xxhash-NOTICE.txt) |
| psycopg binary dependencies | [LGPLv3](notices/LGPL-3.0.txt), PostgreSQL [18.4](notices/PostgreSQL-18.4-COPYRIGHT.txt) and [18.6](notices/PostgreSQL-18.6-COPYRIGHT.txt), OpenSSL [3.5.8](notices/OpenSSL-3.5.8-LICENSE.txt) and [3.6.3](notices/OpenSSL-3.6.3-LICENSE.txt), [Kerberos](notices/Kerberos-1.22.2-NOTICE.txt), and [OpenLDAP](notices/OpenLDAP-2.6.14-LICENSE.txt) |
| LangSmith 0.11.0 | [MIT license](notices/langsmith-0.11.0-LICENSE.txt) |
| prompt-toolkit 3.0.53 and wcwidth 0.9.1 | Terminal rendering and input handling. prompt-toolkit retains its BSD 3-Clause license and wcwidth retains its MIT license in their original dependency wheels. |

Each native bundle generates its own `dependency-inventory.json` from the exact
application wheel and target-selected wheelhouse. The inventory records wheel
hashes and sizes, declared package/license metadata, and the paths and hashes of
observed license, notice, embedded SBOM, and native-library members. Its hash is
bound into that bundle's `build-identity.json` and `manifest.json`. Platform
inventories can differ and must stay with the bundle they describe.

The stable [source manifest](notices/source-manifest-1.0.0.json) identifies the
verified upstream source archives and supplemental notices used to build
`opsgraph-1.0.0-third-party-sources.tar.gz`. The source supplement includes that
manifest, the recorded source files, the listed notices, and checksums. Original
wheel license/notice members remain in the wheels shipped by each native bundle.

These inventories and source records identify the delivered artifact set; they
are not legal or security certification. See [stable distribution](distribution.md)
for the complete 1.0.0 artifact contract.

## Local API reference and MCP

The V2 [source manifest](notices/source-manifest-2.0.0.json) is bound to its
runtime lock and covers the FastMCP and MCP SDK dependencies separately from the
historical 1.0.0 package. The offline REST reference ships the exact JavaScript,
CSS, Apache-2.0 license and notices from Swagger UI Dist 5.36.0 inside
`opsgraph/api/_swagger`. The V2 source manifest includes both the matching
Swagger UI upstream source and the original npm distribution. The [MCP ADR](../adr/0001-local-fastmcp.md)
records the distribution integrity and version.

The V2 source manifest also records sources and build recipes for native code
introduced by the MCP dependencies:

| Component | Included material and platform scope |
| --- | --- |
| cryptography 50.0.2 | PyCA source and build recipes; static OpenSSL 4.0.3 source for Linux x64/arm64, macOS arm64 and Windows x64. OpenSSL [license](notices/OpenSSL-4.0.3-LICENSE.txt), [authors](notices/OpenSSL-4.0.3-AUTHORS.md), and [acknowledgements](notices/OpenSSL-4.0.3-ACKNOWLEDGEMENTS.md). |
| cryptography 50.0.2 and rpds-py 2026.9.1 | Locked Cargo crate archives and upstream Rust standard-library source 1.98.1 (cryptography on all targets; rpds-py on macOS arm64 and Windows x64) and 1.99.0 (rpds-py on Linux x64/arm64). The [Rust notices](notices/Rust-native-NOTICES.txt) identify the original archive members and their hashes; the archives retain the exact original bytes. |
| CFFI 2.1.1 | Original CFFI source and build recipe, [libffi 3.4.6 license](notices/libffi-3.4.6-LICENSE.txt) for the statically linked Linux x64/arm64 library, and the distinct [Windows x64 vendored libffi license](notices/CFFI-Windows-libffi-LICENSE.txt). The inspected macOS arm64 wheel uses system libffi. |
| caio 0.12.10 | Original caio source and build recipe. [Threadpool notice](notices/caio-threadpool-NOTICE.txt) for the C sources built into the Linux x64/arm64 and macOS arm64 wheels. The inspected Windows x64 wheel is pure Python. |
| pywin32 Build 312 | Commit-pinned upstream source, including Scintilla and MAPIStubLibrary. The Windows x64 wheel retains the upstream license and applicable component notices, including MAPI's separate notice. |

The platform descriptions identify the inspected wheel families. Check the
inventory of the exact final wheelhouses and container images before publishing.
This record does not establish a byte-for-byte upstream wheel rebuild.

## Database hosting logos

The source chooser bundles PostgreSQL, Supabase, AWS, Google Cloud, Azure and
DigitalOcean logos from [Devicon](https://github.com/devicons/devicon) under its
MIT license, and Neon from [Simple Icons](https://github.com/simple-icons/simple-icons)
under CC0. The installed web assets include both license texts and a
`provider-icons/provenance.json` manifest with exact upstream commit URLs and
SHA-256 hashes. They load locally without third-party asset requests. Provider
names and trademarks remain with their owners; inclusion identifies the hosting
route and does not imply endorsement or verified provider compatibility.
