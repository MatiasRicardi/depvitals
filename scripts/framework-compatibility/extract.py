"""Extract a bounded GitHub snapshot to a fresh private directory, as data."""
import gzip
import os
from pathlib import Path
import sys
import tarfile


MAX_EXPANDED = 1024 * 1024 * 1024
MAX_FILE = 64 * 1024 * 1024
MAX_METADATA = 256 * 1024
MAX_ENTRIES = 100_000


class BoundedReader:
    def __init__(self, stream):
        self.stream = stream
        self.read_bytes = 0

    def read(self, size):
        result = self.stream.read(size)
        self.read_bytes += len(result)
        if self.read_bytes > MAX_EXPANDED:
            raise ValueError("archive expanded past its limit")
        return result


class BoundedTarInfo(tarfile.TarInfo):
    def _proc_pax(self, archive):
        if self.size < 0 or self.size > MAX_METADATA:
            raise ValueError("invalid PAX header size")
        return super()._proc_pax(archive)

    def _proc_gnulong(self, archive):
        if self.size < 0 or self.size > MAX_METADATA:
            raise ValueError("invalid GNU header size")
        return super()._proc_gnulong(archive)

    def _proc_sparse(self, *_):
        raise ValueError("sparse files are unsupported")

    _proc_gnusparse_00 = _proc_sparse
    _proc_gnusparse_01 = _proc_sparse
    _proc_gnusparse_10 = _proc_sparse


def extract(source, destination):
    prefix = None
    entries = set()
    links = set()
    unavailable = destination.parent / "unavailable-link-target"
    if os.path.lexists(unavailable):
        raise ValueError("link guard path already exists")
    with gzip.open(source, "rb") as compressed:
        plain = BoundedReader(compressed)
        with tarfile.open(fileobj=plain, mode="r|", tarinfo=BoundedTarInfo) as archive:
            for member in archive:
                path = member.name.split("/")
                if (
                    len(entries) >= MAX_ENTRIES
                    or not member.name
                    or len(member.name) > 1024
                    or len(path) > 48
                    or any(
                        component in ("", ".", "..")
                        or len(os.fsencode(component)) > 255
                        or "\\" in component
                        or ":" in component
                        or any(ord(c) < 32 or ord(c) == 127 for c in component)
                        for component in path
                    )
                    or member.name in entries
                    or member.size < 0
                    or member.size > MAX_FILE
                    or member.sparse is not None
                ):
                    raise ValueError("invalid archive member")
                if prefix is None:
                    if len(path) != 1 or not member.isdir():
                        raise ValueError("archive must have a single root directory")
                    prefix = path[0]
                if path[0] != prefix or any(
                    "/".join(path[:index]) in links for index in range(1, len(path))
                ):
                    raise ValueError("archive member outside its directory tree")
                entries.add(member.name)
                target = destination.joinpath(*path[1:])
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True)
                elif member.isfile():
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with archive.extractfile(member) as data, target.open("xb") as output:
                        while chunk := data.read(1024 * 1024):
                            output.write(chunk)
                    target.chmod(0o400)
                elif member.issym():
                    # Preserve lstat and directory entries without using any archived link target.
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.symlink_to(unavailable)
                    links.add(member.name)
                else:
                    raise ValueError("unsupported archive member")
        # Consume the trailer to check the gzip checksum and bound trailing data too.
        while plain.read(1024 * 1024):
            pass
    if prefix is None:
        raise ValueError("empty archive")


if __name__ == "__main__":
    try:
        extract(Path(sys.argv[1]), Path(sys.argv[2]))
    except Exception:
        sys.exit("Snapshot archive rejected by extraction guard.")
