export function createRoomEntry<Room>(load: () => Promise<Room>) {
  let loaded: { room: Room } | undefined;
  let loading: Promise<Room> | undefined;
  let pending: object | undefined;

  return {
    enter(commit: (room: Room) => void, onError: () => void): void {
      if (pending) return;
      if (loaded) {
        commit(loaded.room);
        return;
      }

      const request = {};
      pending = request;
      loading ??= load().then((room) => {
        loaded = { room };
        loading = undefined;
        return room;
      }, (error: unknown) => {
        loading = undefined;
        throw error;
      });

      void loading.then((room) => {
        if (pending !== request) return;
        pending = undefined;
        commit(room);
      }, () => {
        if (pending !== request) return;
        pending = undefined;
        onError();
      });
    },
    cancel(): void {
      pending = undefined;
    },
  };
}
