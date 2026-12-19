import type { BranchLog, ShareKey } from '../../../device/revisions/branches'
import type { Notebook as Book } from '../../../device/revisions/client'
declare module '../../../device/revisions/client' {
    interface Notebook {
        branchLog():Promise<BranchLog>
    }
    function openSharedBranch(relay:string,share:ShareKey,signal:AbortSignal):Promise<Book>
}
