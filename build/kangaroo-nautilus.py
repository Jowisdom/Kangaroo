"""Open Kangaroo document directories from the GNOME Files context menu."""

import os
import subprocess

from gi.repository import GObject, Nautilus


class KangarooMenuProvider(GObject.GObject, Nautilus.MenuProvider):
    def get_file_items(self, files):
        if len(files) != 1:
            return []
        file = files[0]
        location = file.get_location()
        path = location.get_path() if location else None
        if not path or not path.lower().endswith('.kangaroo') or not file.is_directory():
            return []

        item = Nautilus.MenuItem(
            name='Kangaroo::OpenDocument',
            label='用 Kangaroo 打开',
            tip='在 Kangaroo 中打开此文档',
        )
        item.connect('activate', self._open_document, path)
        return [item]

    @staticmethod
    def _open_document(_item, path):
        subprocess.Popen(['/usr/bin/kangaroo', os.path.abspath(path)], close_fds=True)
