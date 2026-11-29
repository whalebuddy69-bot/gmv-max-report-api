import { afterEach,describe,expect,it,vi } from "vitest";
import { createCreatorContinuousPollScheduler } from "./creatorContinuousPollScheduler";

afterEach(()=>{vi.useRealTimers();});
describe("one-minute continuous Creator check staggering",()=>{
  it("checks each of all ten scopes once a minute at fixed 0..18 second offsets and starts only once",async()=>{
    vi.useFakeTimers();vi.setSystemTime(0);
    const times=Array.from({length:10},()=>[] as number[]),order:string[]=[];
    const tasks=times.map((events,index)=>vi.fn(async()=>{events.push(Date.now());order.push(String(index));}));
    const beforeMinute=vi.fn(()=>{order.push("legacy");});
    const scheduler=createCreatorContinuousPollScheduler({tasks,beforeMinute});
    scheduler.start();scheduler.start();
    await vi.advanceTimersByTimeAsync(59_999);expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);expect(order).toEqual(["legacy","0"]);
    for(let index=1;index<10;index++){
      await vi.advanceTimersByTimeAsync(2_000);
      expect(order).toEqual(["legacy",...Array.from({length:index+1},(_,n)=>String(n))]);
    }
    await vi.advanceTimersByTimeAsync(120_000); // three complete staggered minute windows
    times.forEach((events,index)=>expect(events).toEqual([60_000+index*2_000,120_000+index*2_000,180_000+index*2_000]));
    expect(beforeMinute).toHaveBeenCalledTimes(3);
    expect(order.slice(11,13)).toEqual(["legacy","0"]);
    scheduler.close();
  });
  it("cancels pending offsets and future intervals on close, including repeated start/close",async()=>{
    vi.useFakeTimers();const tasks=Array.from({length:10},()=>vi.fn(async()=>{})),beforeMinute=vi.fn();
    const scheduler=createCreatorContinuousPollScheduler({tasks,beforeMinute});scheduler.start();
    await vi.advanceTimersByTimeAsync(60_000);expect(tasks[0]).toHaveBeenCalledTimes(1);
    scheduler.close();scheduler.close();scheduler.start();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(beforeMinute).toHaveBeenCalledTimes(1);expect(tasks[0]).toHaveBeenCalledTimes(1);
    tasks.slice(1).forEach(task=>expect(task).not.toHaveBeenCalled());expect(vi.getTimerCount()).toBe(0);
  });
  it("rejects an unreviewed eleventh polling scope",()=>{
    expect(()=>createCreatorContinuousPollScheduler({tasks:Array.from({length:11},()=>async()=>{}),beforeMinute:()=>{}}))
      .toThrow("CONTINUOUS_POLL_SCOPE_LIMIT");
  });
  it("retains the service's in-flight guard without resetting it after a slow or failed check",async()=>{
    vi.useFakeTimers();let busy=false,release!:()=>void,active=0,maximumActive=0;
    const guarded=vi.fn(async()=>{
      if(busy)return;busy=true;active++;maximumActive=Math.max(maximumActive,active);
      try{await new Promise<void>(resolve=>{release=resolve;});}finally{busy=false;active--;}
    });
    const rejected=vi.fn(async()=>{throw new Error("read unavailable");}),other=vi.fn(async()=>{});
    const scheduler=createCreatorContinuousPollScheduler({tasks:[guarded,rejected,other],beforeMinute:()=>{}});scheduler.start();
    await vi.advanceTimersByTimeAsync(124_000);
    expect(guarded).toHaveBeenCalledTimes(2);expect(maximumActive).toBe(1);expect(active).toBe(1);
    expect(rejected).toHaveBeenCalledTimes(2);expect(other).toHaveBeenCalledTimes(2);
    release();await Promise.resolve();expect(active).toBe(0);
    scheduler.close();
  });
});
