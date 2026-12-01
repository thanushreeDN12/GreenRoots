import { ADDPROGRAM, FETCH_ALL_PROGRAMS, GET_USER, FETCH_SINGLE_PROGRAM, UPDATE_USER } from '../constants/actionTypes';
import * as api from '../api/index';

const fetchprograms = () => async (dispatch) => {
  try {
    const response = await api.fetchprograms();
    const programs = Array.isArray(response?.data) ? response.data : [];
    dispatch({ type: FETCH_ALL_PROGRAMS, payload: programs });
    return programs;
  } catch (error) {
    console.error("fetchprograms error:", error.message);
    dispatch({ type: FETCH_ALL_PROGRAMS, payload: [] });
    return [];
  }
};

const fetchSingleProgram = (id) => async (dispatch) => {
  try {
    const response = await api.fetchSingleProgram(id);
    const program = response?.data && (response.data._id || response.data.title) ? response.data : null;
    dispatch({ type: FETCH_SINGLE_PROGRAM, payload: program });
    return program;
  } catch (error) {
    console.error("fetchSingleProgram error:", error.message);
    dispatch({ type: FETCH_SINGLE_PROGRAM, payload: null });
    return null;
  }
};

const addprogram=(program)=> async (dispatch) =>{

    try{
        // console.log('inside action')
        //console.log({title, description})
        //console.log("Sending to backend:", program); 
        const res= await api.addprogram(program)
        // console.log('received response from backend',data)
        dispatch({ type: ADDPROGRAM, payload: res.data})
    }
    catch( error ){
        console.log(error.message)
    }

}

const addProgramIdToUser=({userId, programId, amount})=> async (dispatch) =>{

    try{
        const res= await api.addProgramIdToUser({userId, programId, amount})
        //console.log('received response from backend',res.data)
        dispatch({ type: UPDATE_USER, payload: res.data})
    }
    catch( error ){
        console.log(error.message)
    }
}

const getUser=(id)=> async (dispatch) =>{

    try{
        //console.log('inside action to getuser')
        const res= await api.getUser(id)
        console.log('received response from backend',res.data)
        dispatch({ type: GET_USER, payload: res.data})
    }
    catch( error ){
        console.log(error.message)
    }
}

export {addprogram, getUser,fetchprograms, fetchSingleProgram, addProgramIdToUser}