export function canUseIndexedDB(): boolean {
	return typeof indexedDB !== 'undefined'
}

export function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result)
		request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
	})
}

export function transactionToPromise(transaction: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		transaction.oncomplete = () => resolve()
		transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'))
		transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'))
	})
}

export function openDatabase(args: {
	name: string
	version: number
	upgrade: (database: IDBDatabase, transaction: IDBTransaction, oldVersion: number) => void
}): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(args.name, args.version)
		request.onupgradeneeded = (event) => {
			if (!request.transaction) return
			args.upgrade(request.result, request.transaction, event.oldVersion)
		}
		request.onsuccess = () => resolve(request.result)
		request.onerror = () => reject(request.error ?? new Error(`Failed to open IndexedDB database "${args.name}"`))
		request.onblocked = () => reject(new Error(`IndexedDB database "${args.name}" upgrade was blocked`))
	})
}
